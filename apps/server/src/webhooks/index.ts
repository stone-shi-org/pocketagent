import crypto from 'node:crypto';
import type {
  AgentBuildWatch,
  BambooPlanMapEntry,
  BambooPromptTemplateMapEntry,
  BambooWebhookFilter,
  CiPushSessionRoutingConfig,
  ForgejoActionsPromptTemplateMapEntry,
  ForgejoActionsWebhookFilter,
  ForgejoIssuePromptTemplateMapEntry,
  ForgejoIssueWebhookFilter,
  ForgejoRepoMapEntry,
  JiraEpicOrchestrationConfig,
  JiraProjectMapEntry,
  JiraPromptTemplateMapEntry,
  JiraReviewLoopConfig,
  JiraWebhookFilter,
  Webhook,
  WebhookAuthMode,
  WebhookAutoRoute,
  WebhookConversationMode,
  WebhookDelivery,
  WebhookDeliveryCounts,
  WebhookDeliveryDetail,
  WebhookDeliveryStatus,
  WebhookDeliveryTrigger,
  WebhookDirectoryPolicy,
  QueuedRunSummary,
  WebhookHistoryEntry,
  WebhookHit,
  WebhookOverlapPolicy,
  WebhookRouteCacheEntry,
  WebhookSignatureState,
  WebhookType,
} from '@pocketagent/protocol';
import {
  BAMBOO_PLAN_KEY_RE,
  BAMBOO_SAMPLE_PAYLOAD,
  BambooWebhookFilter as BambooWebhookFilterSchema,
  DEFAULT_BAMBOO_PROMPT_TEMPLATE,
  DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE,
  DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE,
  DEFAULT_JIRA_PROMPT_TEMPLATE,
  FORGEJO_ACTIONS_SAMPLE_PAYLOAD,
  FORGEJO_ISSUE_SAMPLE_PAYLOAD,
  FORGEJO_REPO_RE,
  ForgejoActionsWebhookFilter as ForgejoActionsWebhookFilterSchema,
  ForgejoIssueWebhookFilter as ForgejoIssueWebhookFilterSchema,
  JIRA_PROJECT_KEY_RE,
  JIRA_SAMPLE_PAYLOAD,
  JiraWebhookFilter as JiraWebhookFilterSchema,
  bambooTemplateVariables,
  clampTitle,
  forgejoActionsTemplateVariables,
  forgejoIssueTemplateVariables,
  jiraTemplateVariables,
  RETRYABLE_DELIVERY_STATUSES,
  parsePocketAgentId,
  plannerModelHasCapability,
  pocketAgentId,
  renderBambooTemplate,
  renderForgejoActionsTemplate,
  renderForgejoIssueTemplate,
  renderJiraTemplate,
} from '@pocketagent/protocol';
import type {
  Db,
  WebhookDeliveryRow,
  WebhookHitLogRow,
  WebhookIssueSessionRow,
  WebhookRow,
} from '../db/index.js';
import {
  confirmWebhookRouteCacheEntry,
  countActiveWebhookDeliveries,
  deleteWebhook,
  deleteWebhookDeliveriesFor,
  deleteWebhookIssueSession,
  dismissWebhookRouteCacheEntry,
  insertWebhook,
  insertWebhookDelivery,
  insertWebhookHit,
  markStaleWebhookDeliveriesFailed,
  pruneOldWebhookDeliveries,
  pruneOldWebhookHits,
  pruneOldWebhookIssueSessions,
  readActiveWebhookDeliveries,
  readAgentDefaults,
  readLastRunAgentForIssue,
  readLastPushRoutedFailureForSubject,
  readEpicOrchestration,
  readEpicOrchestrationById,
  readLastSettledWebhookDeliveryAtForIssue,
  readOpenWebhookDeliveriesForIssue,
  readQueuedWebhookDeliveries,
  readReviewLoop,
  readWebhook,
  readWebhookBySlug,
  readWebhookDeliveries,
  readWebhookDelivery,
  readWebhookHits,
  readWebhookIssueSession,
  readWebhookRouteCacheEntry,
  readWebhooks,
  updateWebhook,
  updateWebhookDelivery,
  upsertWebhookIssueSession,
  upsertWebhookRouteCacheEntry,
} from '../db/index.js';
import { readGitOriginUrl } from '../routes/capabilities.js';
import {
  detectAllRoutesForWebhook,
  detectRouteForKey,
  discoverCandidateRepos,
  toWebhookRouteCacheEntry,
  validateAndPruneRouteCacheSync,
} from './route-detect.js';
import { readPlannerModels } from '../planner/store.js';
import type { SessionManager, StructuredLikeSession } from '../sessions/manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import { isContained } from '../workspaces/index.js';
import { WorktreeError, type WorktreeService } from '../git/worktree.js';
import { WorkspaceError } from '../workspaces/index.js';
import { PlannerChatError } from '../planner/chats.js';
import { structuredAgentProblem } from '../routes/shared.js';
import {
  buildReviewLoopOrchestratorPrompt,
  parseReviewLoopConfig,
  shouldEngageReviewLoop,
  type ReviewLoopService,
} from './review-loop.js';
import {
  buildEpicOrchestratorPrompt,
  captureWorktreeHead,
  mintEpicBranchName,
  parseEpicOrchestrationConfig,
  shouldEngageEpicOrchestration,
  type EpicOrchestrationService,
} from './epic-orchestration.js';
import type {
  WebhookFailureLogFetchParams,
  WebhookFailureLogFetchResult,
} from '../ci/index.js';
import {
  evaluatePushSessionRouting,
  normalizePushSessionRoutingConfig,
  parsePushSessionRoutingConfig,
  type GitBranchResolution,
  type PriorPushRoutedTarget,
} from './push-routing.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { CustomClaudeProviderStore } from '../agents/custom-providers-store.js';
import { safeTokenEqual } from '../auth/index.js';
import type { PocketRunSpec, RunSink, RunSpec } from '../runs/executor.js';
import { RunExecutor, mintBranchName } from '../runs/executor.js';
import type { RemoteRunExecutor, RemoteRunSink, RemoteStartOutcome, RemoteStartSpec } from '../runs/remote.js';
import type { WebhookRoutingStore } from './routing-store.js';
import type { PlannerChatService } from '../planner/chats.js';
import type { PlannerWorkspaceRegistry } from '../planner/workspaces.js';
import type { QueueStore, QueuedItem } from '../runs/queue.js';
import { RunQueue } from '../runs/queue.js';
import { treeRootOf, worktreePathFor } from '../git/worktree-paths.js';
import type { JiraEventFacts, JiraIssueRunActivity } from './jira.js';
import {
  evaluateJiraFilter,
  hasSkipQueueLabel,
  parseJiraEvent,
  resolveComponentBranchName,
  resolveLabelOverrides,
  resolveProjectRoute,
  resolvePromptTemplate,
} from './jira.js';
import type { BambooEventFacts } from './bamboo.js';
import {
  evaluateBambooFilter,
  parseBambooEvent,
  resolvePlanRoute,
  resolvePromptTemplateByBuildState,
} from './bamboo.js';
import type { ForgejoActionsEventFacts, ForgejoHeaderHints } from './forgejo-actions.js';
import {
  evaluateForgejoActionsFilter,
  parseForgejoActionsEvent,
  resolveForgejoRepoRoute,
  resolvePromptTemplateByForgejoBuildState,
} from './forgejo-actions.js';
import type { ForgejoIssueEventFacts } from './forgejo-issue.js';
import {
  evaluateForgejoIssueFilter,
  parseForgejoIssueEvent,
  resolvePromptTemplateByForgejoLabels,
} from './forgejo-issue.js';

/** The parsed facts for any provider — everything past parsing treats this opaquely by field, not by type. */
type AnyEventFacts =
  | JiraEventFacts
  | BambooEventFacts
  | ForgejoActionsEventFacts
  | ForgejoIssueEventFacts;

type AnyRouteMapEntry = JiraProjectMapEntry | BambooPlanMapEntry | ForgejoRepoMapEntry;
type AnyPromptTemplateMapEntry =
  | JiraPromptTemplateMapEntry
  | BambooPromptTemplateMapEntry
  | ForgejoActionsPromptTemplateMapEntry
  | ForgejoIssuePromptTemplateMapEntry;
type AnyWebhookFilter =
  | JiraWebhookFilter
  | BambooWebhookFilter
  | ForgejoActionsWebhookFilter
  | ForgejoIssueWebhookFilter;

function parseEventForType(
  type: WebhookType,
  payload: unknown,
  hints?: ForgejoHeaderHints,
): { ok: true; facts: AnyEventFacts } | { ok: false; reason: string } {
  if (type === 'bamboo') return parseBambooEvent(payload);
  if (type === 'forgejo-actions') return parseForgejoActionsEvent(payload, hints);
  if (type === 'forgejo-issue') return parseForgejoIssueEvent(payload, hints);
  return parseJiraEvent(payload);
}

function samplePayloadForType(type: WebhookType): unknown {
  if (type === 'bamboo') return BAMBOO_SAMPLE_PAYLOAD;
  if (type === 'forgejo-actions') return FORGEJO_ACTIONS_SAMPLE_PAYLOAD;
  if (type === 'forgejo-issue') return FORGEJO_ISSUE_SAMPLE_PAYLOAD;
  return JIRA_SAMPLE_PAYLOAD;
}

/** The subject key used structurally: the per-subject conversation cache and branch names. */
function subjectKeyOf(type: WebhookType, facts: AnyEventFacts): string {
  if (type === 'bamboo') return (facts as BambooEventFacts).planKey;
  if (type === 'forgejo-actions') return (facts as ForgejoActionsEventFacts).subjectKey;
  if (type === 'forgejo-issue') return (facts as ForgejoIssueEventFacts).issueKey;
  return (facts as JiraEventFacts).issueKey;
}

/** The key project/plan/repo routing matches against. */
function routeKeyOf(type: WebhookType, facts: AnyEventFacts): string | null {
  if (type === 'bamboo') return (facts as BambooEventFacts).planKey;
  if (type === 'forgejo-actions') return (facts as ForgejoActionsEventFacts).repoFullName;
  if (type === 'forgejo-issue') return (facts as ForgejoIssueEventFacts).repoFullName;
  return (facts as JiraEventFacts).projectKey;
}

/** The key prompt-template routing matches against — Jira by issue type, Bamboo/Forgejo Actions by build state. */
function templateRouteKeyOf(type: WebhookType, facts: AnyEventFacts): string | null {
  if (type === 'bamboo') return (facts as BambooEventFacts).buildState;
  if (type === 'forgejo-actions') return (facts as ForgejoActionsEventFacts).buildState;
  if (type === 'forgejo-issue') return null;
  return (facts as JiraEventFacts).issueType;
}

/** A short session title. */
export function titleOf(hookName: string, type: WebhookType, facts: AnyEventFacts): string {
  if (type === 'bamboo') {
    const b = facts as BambooEventFacts;
    return clampTitle(`[${b.planKey}] Build ${b.buildNumber ?? '?'} ${b.buildState.toLowerCase()}`);
  }
  if (type === 'forgejo-actions') {
    const f = facts as ForgejoActionsEventFacts;
    const wf = f.workflow ? ` ${f.workflow}` : '';
    const num = f.runNumber !== null ? ` #${f.runNumber}` : '';
    return clampTitle(`[${f.repoFullName}]${wf}${num} ${f.buildState.toLowerCase()}`);
  }
  if (type === 'forgejo-issue') {
    const f = facts as ForgejoIssueEventFacts;
    return clampTitle(f.title ? `[${f.issueKey}] ${f.title}` : `${hookName} · ${f.issueKey}`);
  }
  const j = facts as JiraEventFacts;
  return clampTitle(j.summary ? `[${j.issueKey}] ${j.summary}` : `${hookName} · ${j.issueKey}`);
}

/** The generic delivery-row fields every provider's facts map onto (see `db/index.ts`'s `issue_key`/`project_key` columns). */
function deliveryRowFieldsOf(
  type: WebhookType,
  facts: AnyEventFacts,
): { event: string; eventType: string | null; issueKey: string; projectKey: string | null; actor: string | null; timestamp: number | null } {
  if (type === 'bamboo') {
    const b = facts as BambooEventFacts;
    return {
      event: b.notification,
      eventType: b.buildState,
      issueKey: b.planKey,
      projectKey: b.projectKey,
      actor: null,
      timestamp: b.timestamp,
    };
  }
  if (type === 'forgejo-actions') {
    const f = facts as ForgejoActionsEventFacts;
    return {
      event: f.event,
      eventType: f.buildState,
      issueKey: f.subjectKey,
      projectKey: f.repoFullName,
      actor: f.actor,
      timestamp: f.timestamp,
    };
  }
  if (type === 'forgejo-issue') {
    const f = facts as ForgejoIssueEventFacts;
    return {
      event: f.event,
      eventType: f.action,
      issueKey: f.issueKey,
      projectKey: f.repoFullName,
      actor: f.actor,
      timestamp: f.timestamp,
    };
  }
  const j = facts as JiraEventFacts;
  return {
    event: j.event,
    eventType: j.eventType,
    issueKey: j.issueKey,
    projectKey: j.projectKey,
    actor: j.actor,
    timestamp: j.timestamp,
  };
}

/** How often to reconcile deliveries against session liveness and prune. */
const SWEEP_INTERVAL_MS = 30_000;

/** Delivery rows kept per webhook, split by class — see `pruneOldWebhookDeliveries`. */
const KEEP_RUNS_PER_WEBHOOK = 50;
const KEEP_NOISE_PER_WEBHOOK = 20;

/**
 * Rows kept in `webhook_hit_log`, globally rather than per anything — a
 * bad slug flooded by one caller and a hundred different disabled webhooks
 * are the same kind of noise, so one shared budget is enough.
 */
const KEEP_WEBHOOK_HITS = 300;

/** Longest slug attempt recorded, so a huge attacker-supplied path segment cannot bloat storage. */
const MAX_STORED_SLUG_LENGTH = 128;

/** The per-issue conversation cache is a cache; a dropped row costs a fresh chat. */
const ISSUE_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * Session slots a webhook may never take.
 *
 * A webhook has no natural rate ceiling the way a cron ticker does: one Jira
 * bulk edit is hundreds of signed, filtered, entirely legitimate deliveries.
 * Without a reservation they would exhaust `maxSessions` and the human could not
 * start their own chat because Jira ate the pool. "Jira can never consume your
 * last two session slots" is a promise worth keeping, so it is a constant here
 * rather than an emergent property of the caps.
 */
const RESERVED_HUMAN_SESSIONS = 2;

/**
 * How far a payload's own `timestamp` may be from now.
 *
 * The timestamp lives *inside* the signed body, so unlike the delivery header it
 * cannot be altered without breaking the HMAC — which is what makes it usable as
 * a freshness check at all. The window is generous because clock skew between
 * the Jira host and this server causes false rejections, and the observed skew
 * is logged on every rejection: "webhooks stopped working" with no diagnostic is
 * the failure mode of a clock check.
 */
const FRESHNESS_WINDOW_MS = 5 * 60_000;

/** Stored payloads are bounded independently of accepted ones. */
const MAX_STORED_PAYLOAD_BYTES = 64 * 1024;

/** Payload keys scrubbed before persisting — Jira custom fields can hold anything. */
const SECRET_ISH_KEY = /(secret|token|password|authorization|api[-_]?key|credential)/i;

export class WebhookServiceError extends Error {
  override readonly name = 'WebhookServiceError';
  constructor(
    message: string,
    // Only the codes actually thrown from here. Slug-format, reserved-name and
    // agent-transport checks live in the route, where they can produce a better
    // message and answer 400 directly.
    readonly code: 'not_found' | 'slug_taken' | 'invalid_filter' | 'conflict',
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface WebhookServiceOptions {
  db: Db;
  sessions: SessionManager;
  workspaces: WorkspaceRegistry;
  worktrees: WorktreeService;
  agents: AgentRegistry;
  /**
   * PA-10: needed to run a webhook whose agent is a Pocket Agent
   * (`pocket:<plannerWorkspaceId>`) — the registry resolves the id to a
   * display name and proves it still exists, and the chat service runs the turn.
   */
  plannerWorkspaces: PlannerWorkspaceRegistry;
  plannerChats: PlannerChatService;
  /**
   * Needed so a Jira label can name a custom Claude provider by a slug of its
   * display name (`agent:custom-<slug>`) the same way `plannerWorkspaces`
   * lets one name a Pocket Agent — see `resolveLabelOverrides`.
   */
  customClaudeProviders: CustomClaudeProviderStore;
  /** Ceiling shared with interactive sessions; the reservation is carved from it. */
  maxSessions: number;
  /**
   * PA-171: where remote runs go and who may be named. Absent (most tests, and
   * any server never set up for routing) means every mapping row is local — a
   * row naming a host fails its delivery with a reason rather than running here.
   */
  webhookRouting?: WebhookRoutingStore;
  remoteRuns?: RemoteRunExecutor;
  /** PA-198: single-ticket coding → review → rework orchestration service. */
  reviewLoops?: ReviewLoopService;
  /** PA-200: epic orchestration service (dependency-ordered children + optional epic-wide review). */
  epicOrchestrations?: EpicOrchestrationService;
  /** PA-301: injectable git HEAD branch resolver for deterministic push-routing tests. */
  resolveGitBranch?: (cwd: string) => Promise<GitBranchResolution>;
  logger?: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
  /** Injectable for tests, so delivery behaviour is checkable without waiting. */
  now?: () => number;
}

/**
 * PA-301: Callbacks injected from `CiBuildWatchService` into `WebhookService`
 * for attributed push lookup, Bamboo one-shot build lookup, and best-effort
 * failing log fetching (internal-only, never exposed to MCP).
 */
export interface CiPushRoutingCallbacks {
  findForgejoWatchBySha: (
    sha: string,
    opts?: { repoFullName?: string | null; repoPath?: string | null },
  ) => AgentBuildWatch | null;
  findBambooWatchByBuildKey: (
    buildKey: string,
    opts?: { sha?: string | null; repoPath?: string | null },
  ) => AgentBuildWatch | null;
  nudgeBambooBuild: (
    buildResultKey: string,
    opts?: { repoPath?: string | null },
  ) => Promise<{ watch: AgentBuildWatch | null; vcsRevisionKey: string | null }>;
  getWatchById: (watchId: string) => AgentBuildWatch | null;
  updateWatchSessionId: (watchId: string, sessionId: string) => void;
  fetchFailureLogsForWebhook: (
    params: WebhookFailureLogFetchParams,
  ) => Promise<WebhookFailureLogFetchResult>;
}

/** Fields shared by every provider — the part the ticket that added Bamboo called "reuse as-is". */
export interface WebhookSpecCommon {
  name: string;
  slug: string;
  enabled: boolean;
  authMode: WebhookAuthMode;
  cwd: string;
  /** PA-171: the host the top-level `cwd` is on; null/absent = this server. */
  hostId?: string | null;
  agent: string;
  worktreeMode: 'none' | 'new-branch' | 'current-branch';
  model: string | null;
  effort?: string | null;
  skipPermissions: boolean;
  autoSelectAgentModel?: boolean;
  promptTemplate: string;
  conversationMode: WebhookConversationMode;
  overlapPolicy: WebhookOverlapPolicy;
  directoryPolicy: WebhookDirectoryPolicy;
  /** PA-39: whether this webhook honours the `skip-queue` Jira label. */
  skipQueueLabelEnabled: boolean;
  /** The Jira display name this webhook's own comments are posted under. See `db/index.ts`'s `agent_identity` doc comment. */
  agentIdentity?: string;
  /** PA-170: `'off' | 'suggest' | 'auto'`. */
  autoRoute?: WebhookAutoRoute;
  maxConcurrent: number;
  storePayloads: boolean;
}

/** The fields a create/update accepts, already normalized by the route. */
export type WebhookSpec =
  | (WebhookSpecCommon & {
      type: 'jira';
      filter: JiraWebhookFilter;
      projectMap: JiraProjectMapEntry[];
      promptTemplateMap?: JiraPromptTemplateMapEntry[];
      reviewLoop?: JiraReviewLoopConfig | null;
      epicOrchestration?: JiraEpicOrchestrationConfig | null;
    })
  | (WebhookSpecCommon & {
      type: 'bamboo';
      filter: BambooWebhookFilter;
      planMap: BambooPlanMapEntry[];
      promptTemplateMap?: BambooPromptTemplateMapEntry[];
      pushSessionRouting?: CiPushSessionRoutingConfig | null;
    })
  | (WebhookSpecCommon & {
      type: 'forgejo-actions';
      filter: ForgejoActionsWebhookFilter;
      repoMap: ForgejoRepoMapEntry[];
      promptTemplateMap?: ForgejoActionsPromptTemplateMapEntry[];
      pushSessionRouting?: CiPushSessionRoutingConfig | null;
    })
  | (WebhookSpecCommon & {
      type: 'forgejo-issue';
      filter: ForgejoIssueWebhookFilter;
      repoMap: ForgejoRepoMapEntry[];
      promptTemplateMap?: ForgejoIssuePromptTemplateMapEntry[];
    });

interface WebhookSpecConfigPatch {
  filter?: AnyWebhookFilter;
  routeMap?: AnyRouteMapEntry[];
  promptTemplateMap?: AnyPromptTemplateMapEntry[];
  reviewLoop?: JiraReviewLoopConfig | null;
  epicOrchestration?: JiraEpicOrchestrationConfig | null;
  pushSessionRouting?: CiPushSessionRoutingConfig | null;
}

/** What the delivery route needs back to answer the request. */
export interface DeliveryOutcome {
  status: WebhookDeliveryStatus;
  httpStatus: number;
  deliveryId: string | null;
  sessionId: string | null;
  /**
   * PA-10: set instead of `sessionId` when the delivery ran in a Pocket Agent.
   *
   * Only consumed by `POST /api/webhooks/:id/test`, whose caller (the editor's
   * "Send test" button) navigates straight to what the test started. Without
   * it, testing a pocket webhook looks like nothing happened: `sessionId` is
   * null by design and `reason` is null on success, so the editor had no branch
   * to take. Never reaches `/api/hooks/:slug`'s response, which says nothing
   * about internals to an unauthenticated caller.
   */
  plannerChatId?: string | null;
  reason: string | null;
  duplicate: boolean;
}

/**
 * Everything needed to start one delivery's run, decided at delivery time.
 *
 * Serialized into `webhook_deliveries.queued_spec_json` when a delivery has to
 * wait. Deliberately *not* the facts it was derived from: re-deriving later
 * would re-read a payload that may not have been stored and re-decide the
 * agent, model and branch against a webhook whose configuration has since
 * changed. What was decided is what runs.
 *
 * The per-issue conversation decision is the one thing *not* frozen — see
 * `startRun`. Whether an issue's conversation is live, ended, or elsewhere is a
 * fact about right now, so it is asked again at the moment the run starts.
 */
/**
 * PA-301: Minimal, log-free metadata persisted in `queued_spec_json` so CI
 * failure logs are fetched right before delivery and never written raw into
 * SQLite.
 */
type FrozenCiLogFetchSpec =
  | {
      kind: 'forgejo';
      watchId: string | null;
      repoFullName: string;
      runId: string | null;
      buildNumber: number | null;
      sha: string | null;
      repositoryUrl: string | null;
      buildKey: string;
    }
  | {
      kind: 'bamboo';
      watchId: string | null;
      buildResultKey: string;
      buildKey: string;
    };

interface FrozenRun {
  subjectKey: string;
  prompt: string;
  /** The routed project directory, before any worktree is made. */
  cwd: string;
  /**
   * The effective agent, after any Jira-label override.
   *
   * Frozen with the rest, because a label can move a delivery *across* the
   * coding/pocket boundary in either direction (PA-10) and re-resolving when a
   * queued run finally starts could pick a different kind of agent than the one
   * this delivery was accepted as.
   */
  agent: string;
  /**
   * Which kind of run, resolved before the queue sees it — the two take
   * different spec types, and only one of them occupies a working tree.
   */
  spec:
    | { kind: 'coding'; run: Omit<RunSpec, 'prompt'> }
    | { kind: 'pocket'; run: Omit<PocketRunSpec, 'prompt'> }
    | {
        kind: 'review-loop';
        run: {
          orchestratorWorkspaceId: string;
          orchestratorModel: string | null;
          workerAgent: string;
          workerModel: string | null;
          worktreeCwd: string;
          existingWorkerSessionId: string | null;
          existingWorkerAgentSessionId: string | null;
          title: string;
          skipPermissions: boolean;
          reviewLoop: JiraReviewLoopConfig;
          initialLabels?: string[];
        };
      }
    | {
        kind: 'epic-orchestration';
        run: {
          orchestratorWorkspaceId: string;
          orchestratorModel: string | null;
          defaultWorkerAgent: string;
          defaultWorkerModel: string | null;
          worktreeCwd: string;
          branchName: string;
          baseCommit: string | null;
          reviewEnabled: boolean;
          title: string;
          skipPermissions: boolean;
          epicConfig: JiraEpicOrchestrationConfig;
          initialLabels?: string[];
          payload?: unknown;
        };
      }
    | {
        kind: 'push-session';
        run: {
          watchId: string | null;
          pushedAt: number | null;
          targetSessionId: string;
          targetAgentSessionId: string | null;
          targetAgent: string;
          targetCwd: string;
          targetSkipPermissions: boolean;
          expectedBranch: string | null;
          buildState: 'Failed' | 'Recovered' | 'Successful';
          buildLabel: string;
          title: string;
          /** Normal webhook fallback spec if re-validation fails after waiting in RunQueue. */
          fallback:
            | {
                kind: 'coding';
                run: Omit<RunSpec, 'prompt'>;
                cwd: string;
                agent: string;
                sharedTree?: string | null;
                sharedBranchName?: string | null;
              }
            | {
                kind: 'pocket';
                run: Omit<PocketRunSpec, 'prompt'>;
                cwd: string;
                agent: string;
                sharedTree?: null;
                sharedBranchName?: null;
              };
          fallbackPrompt: string;
          /** Original webhook directory policy & skip-queue disclosure frozen before push routing. */
          fallbackDirectoryPolicy?: WebhookDirectoryPolicy;
          fallbackSkippedByLabel?: boolean;
        };
      };
  /**
   * PA-39: the directory policy this *delivery* runs under — `hook.directory_policy`,
   * unless the `skip-queue` label overrode it to `'allow'`. Frozen for the same
   * reason `agent` is: decided once, at dispatch time, alongside the rest of
   * what this delivery will do. In practice this only matters for disclosure —
   * a delivery whose policy resolves to `'allow'` never reaches the queue at
   * all, so a delivery that *is* queued was never label-exempted and
   * `runQueued` has nothing new to re-check.
   */
  directoryPolicy: WebhookDirectoryPolicy;
  /** Whether `directoryPolicy` above is `'allow'` because of the label specifically. */
  skippedByLabel: boolean;
  /** PA-170: disclosure string when this delivery was auto-routed via route detection. */
  autoRoutedReason?: string | null;
  /**
   * PA-171: the host the route named, or null for this server. Frozen with
   * the rest, though a remote run never queues here: the field is optional so
   * a spec frozen before it existed reads as local.
   */
  hostId?: string | null;
  /**
   * Sanitized component-derived shared branch (`feature/<component>`) when a
   * Jira delivery uses `worktreeMode: 'new-branch'` with a component, or null
   * when a fresh unique branch should be minted. Optional so specs frozen
   * before this existed read as null.
   */
  sharedBranchName?: string | null;
  /** PA-301: best-effort CI failure log fetch parameters (IDs/keys only, never raw logs). */
  ciLogFetch?: FrozenCiLogFetchSpec | null;
}

export class WebhookService {
  private timer: NodeJS.Timeout | null = null;
  private readonly db: Db;
  private readonly executor: RunExecutor;
  /**
   * The directory queue (PA-11), and which tree each in-flight delivery holds.
   *
   * `heldKeys` is what makes the release exact: a delivery that was granted a
   * tree has to hand back the *same* key when it settles, and asking the row
   * for it later would break for a delivery that started without queueing at
   * all (the common case, which still holds a tree while it runs).
   */
  private readonly queue: RunQueue;
  private readonly heldKeys = new Map<string, string>();
  /**
   * PA-171: deliveries mid-dispatch to another host — the row is open, its
   * `remote_host_id` is set, and there is no `remote_ref` yet. The sweep must
   * not mistake one for a dispatch that died with nothing to wait on.
   */
  private readonly dispatching = new Set<string>();
  private unsubscribeTreeIdle: (() => void) | null = null;
  /**
   * Set by `stop()`. The one deferred re-check in
   * `forgetDeadCachedConversation` reads the database on a later tick; after a
   * shutdown the db handle is closed, so the re-check must recognise a stopped
   * service rather than throw out of a `setImmediate`.
   */
  private stopped = false;
  /** PA-199: set once `queue.init()` has adopted persisted queued deliveries. */
  private queueStarted = false;

  constructor(private readonly opts: WebhookServiceOptions) {
    this.db = opts.db;
    this.executor = new RunExecutor({
      sessions: opts.sessions,
      workspaces: opts.workspaces,
      worktrees: opts.worktrees,
      plannerChats: opts.plannerChats,
      label: 'webhook delivery',
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    this.queue = new RunQueue({
      // Asked of the sessions (plus any interrupted sessions pending boot
      // re-activation and any PA-198 worktrees held during post-review git
      // verification), never cached — see `SessionManager.busyTreeRoots`.
      busyTreeRoots: () => [
        ...opts.sessions.busyTreeRoots(),
        ...this.pendingTreeRootsProvider(),
        ...(opts.reviewLoops?.awaitingReviewerTreeRoots() ?? []),
        ...(opts.epicOrchestrations?.awaitingReviewerTreeRoots() ?? []),
      ],
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
    });
    this.queue.register(this.queueStore);
    opts.reviewLoops?.setDeliverySettler((deliveryId, webhookId, status, error, reason) => {
      this.settleDelivery(deliveryId, webhookId, status, error, undefined, reason);
    });
    opts.reviewLoops?.setReviewerTreeReleasedHandler(() => {
      this.queue.pump();
    });
    opts.epicOrchestrations?.setDeliverySettler((deliveryId, webhookId, status, error, reason) => {
      this.settleDelivery(deliveryId, webhookId, status, error, undefined, reason);
    });
    opts.epicOrchestrations?.setReviewerTreeReleasedHandler(() => {
      this.queue.pump();
    });
  }

  /**
   * How the queue reads and writes `webhook_deliveries`.
   *
   * `RunQueue` itself never touches a table, exactly as `RunExecutor` never
   * does; this is the webhook half of that split.
   */
  private readonly queueStore: QueueStore = {
    pending: (): QueuedItem[] => {
      const items: QueuedItem[] = [];
      for (const row of readQueuedWebhookDeliveries(this.db)) {
        // A row with no frozen spec cannot be run — it can only have come from
        // a write that was interrupted between the status and the spec. Close
        // it out rather than leaving it queued forever behind nothing.
        if (row.queued_spec_json === null || row.queue_key === null) {
          updateWebhookDelivery(this.db, row.id, {
            status: 'failed',
            error: 'This delivery was queued but its saved run was incomplete.',
            finished_at: this.now(),
          });
          continue;
        }
        items.push({
          id: row.id,
          key: row.queue_key,
          enqueuedAt: row.queued_at ?? row.received_at,
          run: () => this.runQueued(row.id, row.queue_key as string),
        });
      }
      return items;
    },
    onQueued: (item, position): void => {
      this.opts.logger?.info(
        { deliveryId: item.id, key: item.key, position },
        'webhook delivery queued behind another agent in the same working tree',
      );
    },
    onDequeued: (item, reason): void => {
      if (reason !== 'cancelled') return;
      // `skipped` already means "never started, on purpose", which is exactly
      // what a human cancelling a waiter is.
      this.closeDeliveryById(item.id, 'skipped', 'Removed from the queue.');
    },
  };

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Reconcile against reality, then start sweeping.
   *
   * Must run *after* `SessionManager.init()`, for the same reason
   * `CronService.init()` must: this reconciles delivery rows against an
   * already-reconciled session table.
   */
  init(opts?: { keepDeliveryIds?: readonly string[]; deferQueueInit?: boolean }): void {
    const failed = markStaleWebhookDeliveriesFailed(this.db, this.now(), opts?.keepDeliveryIds ?? []);
    if (failed > 0) {
      this.opts.logger?.info(
        { failed },
        'closed out webhook deliveries left open by a previous server',
      );
    }
    // Only now is the liveness picture true, so only now can the queue decide
    // what is free. `markStaleWebhookDeliveriesFailed` deliberately leaves
    // `queued` rows alone (see `QUEUED_DELIVERY`), so this adopts them.
    // PA-171: `markStaleWebhookDeliveriesFailed` leaves a remote row with a
    // ref alone — its work is on another machine and survived this restart —
    // so waiting resumes now rather than on the first sweep.
    for (const row of readActiveWebhookDeliveries(this.db)) {
      if ((row.remote_host_id ?? null) !== null) this.resumeRemoteRun(row);
    }
    this.unsubscribeTreeIdle = this.opts.sessions.onTreeIdle(() => this.queue.pump());
    if (!opts?.deferQueueInit) {
      this.queueStarted = true;
      this.queue.init();
    }
    this.timer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  /** PA-199: start pumping queued deliveries/prompts after boot re-activation claims active trees. */
  startQueue(): void {
    this.queueStarted = true;
    this.queue.init();
  }

  /** PA-199: nudge the shared RunQueue (e.g. when a pending boot session fails and frees its tree). */
  pumpQueue(): void {
    this.queue.pump();
  }

  /**
   * PA-199 (Round 4 §3): synchronous shutdown cutoff BEFORE `browsers.shutdown()`.
   * Stops accepting new runs and stops `RunQueue`, while keeping in-flight
   * `RunExecutor` watchers attached so any turn that completes cleanly without
   * error during `browsers.shutdown()` still settles its delivery as `'succeeded'`.
   */
  beginShutdown(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.unsubscribeTreeIdle?.();
    this.unsubscribeTreeIdle = null;
    this.queue.clear();
    this.heldKeys.clear();
  }

  /** Stop sweeping and close out (or preserve, PA-199) anything in flight. Called before session shutdown. */
  stop(opts?: { preserveInFlight?: boolean }): void {
    this.beginShutdown();
    if (opts?.preserveInFlight) {
      this.executor.detachAll();
    } else {
      this.executor.abandonAll('The server shut down while this delivery was in progress.');
    }
    // PA-171: stop watching, settle nothing — the next boot resumes each wait.
    this.opts.remoteRuns?.stopAll();
  }

  /** PA-199: predicate provided by the durable-turns coordinator so `sweep()` never fails a delivery waiting to re-activate. */
  private isDeliveryPendingReactivation: (deliveryId: string) => boolean = () => false;
  /** PA-199: tree roots still reserved by interrupted coding sessions waiting in the boot queue. */
  private pendingTreeRootsProvider: () => string[] = () => [];
  /** PA-199 (Round 7 revised C1 / C2 / R7-6): resuming-gate lookup for `per-issue` follow-ups. */
  private resumingSessionFor: (
    idOrConversationId: string,
  ) => { sessionId: string; cwd: string; treeRoot: string } | null = () => null;
  /**
   * PA-260: Optional build-watch speed-up hook invoked on authenticated,
   * non-duplicate `forgejo-actions` deliveries carrying a valid commit SHA.
   * Nudge only; polling stays the source of truth.
   */
  private forgejoActionsBuildNudge:
    | ((nudge: { repoFullName: string; sha: string }) => void)
    | null = null;
  /** PA-301: Internal CI push-routing lookups and best-effort log fetcher. */
  private ciPushRouting: CiPushRoutingCallbacks | null = null;

  setPendingReactivationChecker(fn: (deliveryId: string) => boolean): void {
    this.isDeliveryPendingReactivation = fn;
  }

  setPendingTreeRootsProvider(fn: () => string[]): void {
    this.pendingTreeRootsProvider = fn;
  }

  setSessionResumingChecker(
    fn: (idOrConversationId: string) => { sessionId: string; cwd: string; treeRoot: string } | null,
  ): void {
    this.resumingSessionFor = fn;
  }

  setForgejoActionsBuildNudge(
    fn: ((nudge: { repoFullName: string; sha: string }) => void) | null,
  ): void {
    this.forgejoActionsBuildNudge = fn;
  }

  setCiPushRoutingCallbacks(callbacks: CiPushRoutingCallbacks | null): void {
    this.ciPushRouting = callbacks;
  }

  /**
   * PA-199: admission check for boot re-activation of a webhook coding session.
   * Counts *live* webhook sessions (not rows still queued for re-activation)
   * against both the global webhook budget and the hook's `max_concurrent`.
   */
  canAdmitResumedSession(deliveryId: string): boolean {
    const row = readWebhookDelivery(this.db, deliveryId);
    if (!row) return true;
    const hook = row.webhook_id ? readWebhook(this.db, row.webhook_id) : null;
    let liveTotal = 0;
    let liveForHook = 0;
    for (const active of readActiveWebhookDeliveries(this.db)) {
      if (active.id === deliveryId) continue;
      if ((active.remote_host_id ?? null) !== null) continue;
      if (active.planner_chat_id !== null) continue;
      if (active.session_id !== null && this.executor.isAlive(active.session_id)) {
        liveTotal++;
        if (row.webhook_id !== null && active.webhook_id === row.webhook_id) {
          liveForHook++;
        }
      }
    }
    const globalBudget = Math.max(1, this.opts.maxSessions - RESERVED_HUMAN_SESSIONS);
    if (liveTotal >= globalBudget) return false;
    if (hook && liveForHook >= hook.max_concurrent) return false;
    return true;
  }

  /** PA-199: re-attach `RunExecutor` watcher for a re-activated webhook coding session. */
  reattachResumedSession(deliveryId: string, session: StructuredLikeSession): void {
    const row = readWebhookDelivery(this.db, deliveryId);
    if (!row || (row.status !== 'starting' && row.status !== 'running')) return;
    const sink = this.resumedSinkFor(row);
    this.executor.attachSessionWatcher(deliveryId, session, sink);
  }

  /** PA-199 (Round 4 §4): detach a resumed session watcher without settling. */
  detachResumedSession(deliveryId: string): void {
    this.executor.detachRun(deliveryId);
  }

  /** PA-199: re-attach `RunExecutor` observer for a re-activated webhook Pocket Agent chat. */
  reattachResumedPocketChat(deliveryId: string, chatId: string): void {
    // PA-198 / PA-200: a review-loop or epic-orchestration delivery spans
    // multiple orchestrator turns and is settled by its service's
    // `onOrchestratorTurnFinished`, never by Turn 1's single-turn observer.
    if (this.opts.reviewLoops?.isReviewLoopDelivery(deliveryId)) return;
    if (this.opts.epicOrchestrations?.isEpicOrchestrationDelivery(deliveryId)) return;
    const row = readWebhookDelivery(this.db, deliveryId);
    if (!row || (row.status !== 'starting' && row.status !== 'running')) return;
    const sink = this.resumedSinkFor(row);
    this.executor.attachPocketWatcher(deliveryId, chatId, sink);
  }

  /** PA-199 (R3-5): detach a previously attached Pocket Agent watcher without settling (e.g. superseded by live turn). */
  detachResumedPocketChat(deliveryId: string): void {
    this.executor.detachRun(deliveryId);
  }

  /** PA-199: settle an interrupted webhook delivery that could not be resumed at boot. */
  failDeliveryAtBoot(deliveryId: string, reason: string): void {
    this.executor.detachRun(deliveryId);
    const row = readWebhookDelivery(this.db, deliveryId);
    if (!row) return;
    if (row.status !== 'starting' && row.status !== 'running') return;
    this.settleDelivery(deliveryId, row.webhook_id, 'failed', reason, row.started_at ?? undefined);
  }

  private resumedSinkFor(row: WebhookDeliveryRow): RunSink {
    const hook = row.webhook_id ? readWebhook(this.db, row.webhook_id) : null;
    const startedAt = row.started_at ?? row.received_at;
    const remember =
      hook && row.issue_key
        ? this.issueRememberer(hook, row.issue_key, startedAt, row.cwd ?? hook.cwd, row.agent ?? hook.agent, null)
        : () => {};
    return {
      onCwd: (cwd) => {
        updateWebhookDelivery(this.db, row.id, { cwd });
        remember({ cwd });
      },
      onSessionStarted: (sessionId) => {
        updateWebhookDelivery(this.db, row.id, { status: 'running', session_id: sessionId });
        remember({ sessionId });
      },
      onAgentSessionId: (agentSessionId) => {
        updateWebhookDelivery(this.db, row.id, { agent_session_id: agentSessionId });
        remember({ agentSessionId });
      },
      onPlannerChat: (plannerChatId) => {
        updateWebhookDelivery(this.db, row.id, { status: 'running', planner_chat_id: plannerChatId });
        remember({ plannerChatId });
      },
      onSettled: (status, error) => {
        this.settleDelivery(row.id, row.webhook_id, status, error, startedAt);
      },
    };
  }

  /**
   * Close out deliveries whose session is gone, then prune.
   *
   * Public and synchronous so a test can drive it, exactly as `CronService.tick`
   * is. Liveness is asked of the session, never inferred from a clock: a
   * delivery parked on an unanswered approval is genuinely still running.
   */
  sweep(): void {
    try {
      for (const row of readActiveWebhookDeliveries(this.db)) {
        // PA-171: a remote run, checked first because it may also carry a
        // `planner_chat_id` / `session_id` — ids on another host, which the
        // local liveness checks below know nothing about.
        if ((row.remote_host_id ?? null) !== null) {
          this.resumeRemoteRun(row);
          continue;
        }
        // PA-199: leave deliveries queued for spaced/capped boot re-activation alone.
        if (this.isDeliveryPendingReactivation(row.id)) continue;
        // PA-10: a pocket run. Still-parked and still-streaming runs are both
        // `isPocketRunAlive`, since a pocket run only leaves the executor's
        // in-flight map when it settles — so reaching here means the turn is
        // genuinely gone (its chat was deleted mid-turn, say) and the row would
        // otherwise hold a concurrency slot until the next restart.
        if (row.planner_chat_id !== null) {
          if (this.opts.reviewLoops?.isDeliveryLive(row.id)) continue;
          if (this.opts.epicOrchestrations?.isDeliveryLive(row.id)) continue;
          if (this.executor.isPocketRunAlive(row.id)) continue;
          this.settleDelivery(
            row.id,
            row.webhook_id,
            'failed',
            row.error ?? 'The Pocket Agent chat ended before the delivery completed.',
          );
          continue;
        }
        if (row.session_id === null) continue;
        if (this.executor.isAlive(row.session_id)) continue;
        this.settleDelivery(
          row.id,
          row.webhook_id,
          'failed',
          row.error ?? 'The session ended before the delivery completed.',
        );
      }
      // The backstop for the queue. `onTreeIdle` is the fast path; this catches
      // a tree freed by something that never emitted one — a session evicted by
      // the sweep, a crashed run — so a queue can be late but never stuck.
      this.queue.pump();
      pruneOldWebhookDeliveries(this.db, {
        keepRunsPerWebhook: KEEP_RUNS_PER_WEBHOOK,
        keepNoisePerWebhook: KEEP_NOISE_PER_WEBHOOK,
      });
      pruneOldWebhookIssueSessions(this.db, this.now() - ISSUE_SESSION_TTL_MS);
      pruneOldWebhookHits(this.db, KEEP_WEBHOOK_HITS);
    } catch (err) {
      this.opts.logger?.warn({ err }, 'webhook sweep failed');
    }
  }

  // -------------------------------------------------------------------------
  // Receiving a delivery
  // -------------------------------------------------------------------------

  /**
   * The whole inbound path, from raw bytes to a started run.
   *
   * The order below is load-bearing and is the security design of the feature:
   * authenticate before parsing, claim idempotency before doing any work, and
   * never answer 5xx once the body has been read — Jira Data Center does not
   * retry, so a 5xx loses the event permanently.
   */
  async deliver(input: {
    slug: string;
    rawBody: Buffer;
    signatureHeader: string | null;
    bearerToken: string | null;
    deliveryHeader: string | null;
    eventHeader?: string | null;
    eventTypeHeader?: string | null;
  }): Promise<DeliveryOutcome> {
    // 1. Find the webhook. A missing one, a disabled one and a bad signature are
    //    deliberately indistinguishable from outside; the dummy HMAC below keeps
    //    the work profile similar so timing does not answer what the status
    //    refuses to.
    const hook = readWebhookBySlug(this.db, input.slug);
    if (hook === null || hook.enabled !== 1) {
      verifyAgainstDummyKey(input.rawBody);
      // Recorded the same way regardless of which sub-case this is: doing
      // anything asymmetric between "no such slug" and "that slug, but off"
      // would reopen exactly the timing question the identical response
      // above already closes.
      this.recordHit(input.slug, hook);
      return notFound();
    }

    // 2. Authenticate over the RAW bytes. Not over a re-serialized parse: key
    //    order survives JSON.stringify but whitespace, unicode escaping and
    //    number formatting do not, so that would validate in a unit test with
    //    canonical JSON and fail on every real Jira payload.
    const signature = this.verify(hook, input);
    if (signature.state !== 'valid') {
      const reason =
        signature.state === 'missing'
          ? 'No signature header was present.'
          : 'The signature did not match this webhook’s secret.';
      const id = this.recordTerminal(hook, {
        status: 'rejected',
        signatureState: signature.state,
        reason,
        // Never store the body of an unauthenticated request: it is unbounded
        // attacker-controlled data on an endpoint anyone can reach.
        payload: null,
        payloadBytes: input.rawBody.byteLength,
        deliveryHeader: input.deliveryHeader,
        bodyHash: null,
      });
      return { status: 'rejected', httpStatus: 401, deliveryId: id, sessionId: null, reason, duplicate: false };
    }

    // 3. Parse. Exactly one deserialization, and it happens after the MAC check.
    let payload: unknown;
    try {
      payload = JSON.parse(input.rawBody.toString('utf8'));
    } catch {
      return this.invalid(hook, input, 'The request body was not valid JSON.');
    }

    const parsed = parseEventForType(hook.type as WebhookType, payload, {
      headerEvent: input.eventHeader ?? null,
      headerEventType: input.eventTypeHeader ?? null,
    });
    if (!parsed.ok) return this.invalid(hook, input, parsed.reason);
    const facts: AnyEventFacts = this.maybePromoteForgejoFirstSuccess(hook, parsed.facts);
    const row = deliveryRowFieldsOf(hook.type as WebhookType, facts);

    // 4. Freshness, from the signed body. Skew is logged, because a silent clock
    //    check is indistinguishable from the feature being broken.
    if (row.timestamp !== null) {
      const skew = this.now() - row.timestamp;
      if (Math.abs(skew) > FRESHNESS_WINDOW_MS) {
        this.opts.logger?.warn(
          { webhook: hook.name, skewMs: skew, windowMs: FRESHNESS_WINDOW_MS },
          'rejected a webhook delivery as stale; check the clocks on both hosts',
        );
        return this.invalid(
          hook,
          input,
          `The payload timestamp is ${Math.round(skew / 1000)}s from this server's clock, outside the ${FRESHNESS_WINDOW_MS / 60_000} minute window.`,
        );
      }
    }

    // 5. Claim idempotency. The INSERT *is* the claim: no read-then-write race,
    //    and it survives a restart as an in-memory set would not.
    const bodyHash = sha256(input.rawBody);
    const deliveryId = crypto.randomUUID();
    try {
      insertWebhookDelivery(this.db, {
        ...this.blankRow(hook, deliveryId),
        status: 'starting',
        trigger: 'delivery',
        body_hash: bodyHash,
        delivery_header: input.deliveryHeader,
        signature_state: signature.state,
        event: row.event,
        event_type: row.eventType,
        issue_key: row.issueKey,
        project_key: row.projectKey,
        actor: row.actor,
        payload_json: this.storablePayload(hook, payload),
        payload_bytes: input.rawBody.byteLength,
        payload_truncated: input.rawBody.byteLength > MAX_STORED_PAYLOAD_BYTES ? 1 : 0,
        received_at: this.now(),
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return {
          status: 'duplicate',
          // 200, not 4xx: a duplicate is a success from Jira's point of view,
          // and a 4xx only makes it retry harder.
          httpStatus: 200,
          deliveryId: null,
          sessionId: null,
          reason: 'This exact delivery has already been handled.',
          duplicate: true,
        };
      }
      throw err;
    }

    // PA-260: Optional speed-up — authenticated, non-duplicate `forgejo-actions`
    // deliveries nudge `BuildTracker` to re-poll matching watches immediately,
    // even if this webhook's filter (e.g. `Failed`-only) declines to run an agent.
    if (hook.type === 'forgejo-actions' && this.forgejoActionsBuildNudge !== null) {
      const fjFacts = facts as ForgejoActionsEventFacts;
      if (fjFacts.sha && /^[0-9a-f]{40}$/i.test(fjFacts.sha)) {
        try {
          this.forgejoActionsBuildNudge({
            repoFullName: fjFacts.repoFullName,
            sha: fjFacts.sha.toLowerCase(),
          });
        } catch {
          // Nudge is strictly best-effort and must never affect webhook delivery.
        }
      }
    }

    return this.dispatch(hook, deliveryId, facts, payload);
  }

  /**
   * Filter → concurrency → overlap → run. Shared by real deliveries and tests.
   */
  private async dispatch(
    hook: WebhookRow,
    deliveryId: string,
    facts: AnyEventFacts,
    payload: unknown,
    trigger: 'delivery' | 'test' | 'retry' = 'delivery',
  ): Promise<DeliveryOutcome> {
    const type = hook.type as WebhookType;
    const isLiveWebhookDelivery = trigger === 'delivery';

    const subjectKey = subjectKeyOf(type, facts);
    const conversationKey = hook.conversation_mode === 'per-issue' ? subjectKey : `hook:${hook.id}`;

    // PA-200 (Round 3/4): Before `evaluateJiraFilter` can drop a human label-removal
    // event on a live epic, check if a live epic orchestration owns `(hook.id,
    // subjectKey)` (applying `excludeActors` echo filtering first so our own Jira
    // writes stay filtered as echoes), sync `current_labels_json` ONLY on genuine
    // live deliveries (never stale `retry`/`test` payloads), and forward into
    // `planner_mailbox`.
    if (
      type === 'jira' &&
      this.opts.epicOrchestrations?.hasLiveOrchestrationForWebhookIssue(
        hook.id,
        subjectKey,
        deliveryId,
      )
    ) {
      const filter = this.filterFor(hook) as JiraWebhookFilter;
      const jiraFacts = facts as JiraEventFacts;
      if ((filter.excludeActors?.length ?? 0) > 0) {
        const activity = this.issueRunActivityFor(jiraFacts.issueKey, deliveryId);
        const echoVerdict = evaluateJiraFilter(
          { excludeActors: filter.excludeActors },
          jiraFacts,
          activity,
        );
        if (!echoVerdict.matched) {
          this.closeDelivery(hook, deliveryId, 'filtered', echoVerdict.reason);
          return accepted('filtered', deliveryId, echoVerdict.reason);
        }
      }
      // Keep `current_labels_json` and `review_enabled` in sync atomically inside
      // `forwardHumanEventToLiveEpic` so the mailbox note captures the exact
      // before/after `reviewEnabled` transition (skipped for stale `retry`/`test` payloads).
      const forwarded = this.opts.epicOrchestrations.forwardHumanEventToLiveEpic(
        hook.id,
        subjectKey,
        jiraFacts,
        payload,
        { syncLabels: isLiveWebhookDelivery },
      );
      const reason = forwarded
        ? `An epic orchestration for ${subjectKey} is already in progress; forwarded human update to the orchestrator.`
        : `An epic orchestration for ${subjectKey} is already in progress.`;
      this.closeDelivery(hook, deliveryId, 'skipped', reason);
      return accepted('skipped', deliveryId, reason);
    }

    // PA-198 (Round 3/4): Before `evaluateJiraFilter` can drop a human label-removal
    // event (e.g. a human removing `agent-ready` or `approve` on a webhook whose
    // filter requires `labels: ['agent-ready']`), check if a live review loop owns
    // `(hook.id, subjectKey)`. Still apply `excludeActors` echo filtering first so
    // the orchestrator's own Jira writes remain filtered as echoes; for genuine
    // live deliveries only (never stale `retry`/`test` payloads), refresh
    // `current_labels_json` and forward into `planner_mailbox`.
    if (
      type === 'jira' &&
      this.opts.reviewLoops?.hasLiveLoopForWebhookIssue(hook.id, subjectKey, deliveryId)
    ) {
      const filter = this.filterFor(hook) as JiraWebhookFilter;
      const jiraFacts = facts as JiraEventFacts;
      if ((filter.excludeActors?.length ?? 0) > 0) {
        const activity = this.issueRunActivityFor(jiraFacts.issueKey, deliveryId);
        const echoVerdict = evaluateJiraFilter(
          { excludeActors: filter.excludeActors },
          jiraFacts,
          activity,
        );
        if (!echoVerdict.matched) {
          this.closeDelivery(hook, deliveryId, 'filtered', echoVerdict.reason);
          return accepted('filtered', deliveryId, echoVerdict.reason);
        }
      }
      if (isLiveWebhookDelivery) {
        this.opts.reviewLoops.syncObservedLabelsForLiveLoop(hook.id, subjectKey, jiraFacts.labels);
      }
      const forwarded = this.opts.reviewLoops.forwardHumanEventToLiveLoop(
        hook.id,
        subjectKey,
        jiraFacts,
        payload,
        { syncLabels: isLiveWebhookDelivery },
      );
      const reason = forwarded
        ? `A review loop for ${subjectKey} is already in progress; forwarded human update to the orchestrator.`
        : `A review loop for ${subjectKey} is already in progress.`;
      this.closeDelivery(hook, deliveryId, 'skipped', reason);
      return accepted('skipped', deliveryId, reason);
    }

    // 6. Filter. A non-match is a success that started nothing.
    const verdict =
      type === 'bamboo'
        ? evaluateBambooFilter(this.filterFor(hook) as BambooWebhookFilter, facts as BambooEventFacts)
        : type === 'forgejo-actions'
          ? evaluateForgejoActionsFilter(
              this.filterFor(hook) as ForgejoActionsWebhookFilter,
              facts as ForgejoActionsEventFacts,
            )
          : type === 'forgejo-issue'
            ? (() => {
                const filter = this.filterFor(hook) as ForgejoIssueWebhookFilter;
                const fjFacts = facts as ForgejoIssueEventFacts;
                const activity =
                  (filter.excludeActors?.length ?? 0) > 0
                    ? this.issueRunActivityFor(fjFacts.issueKey, deliveryId)
                    : undefined;
                return evaluateForgejoIssueFilter(filter, fjFacts, activity);
              })()
            : (() => {
                const filter = this.filterFor(hook) as JiraWebhookFilter;
                const jiraFacts = facts as JiraEventFacts;
                const activity =
                  (filter.excludeActors?.length ?? 0) > 0
                    ? this.issueRunActivityFor(jiraFacts.issueKey, deliveryId)
                    : undefined;
                return evaluateJiraFilter(filter, jiraFacts, activity);
              })();
    if (!verdict.matched) {
      this.closeDelivery(hook, deliveryId, 'filtered', verdict.reason);
      return accepted('filtered', deliveryId, verdict.reason);
    }

    // PA-198 / PA-200: Pre-check whether this Jira delivery qualifies for epic
    // orchestration or review-loop orchestration so we can acquire the
    // synchronous dispatch claim BEFORE any `await`.
    const epicMatch =
      type === 'jira' && this.opts.epicOrchestrations
        ? shouldEngageEpicOrchestration(
            hook,
            facts as JiraEventFacts,
            payload,
            this.filterFor(hook) as JiraWebhookFilter,
          )
        : null;
    const reviewLoopPreMatch =
      type === 'jira' && epicMatch === null && this.opts.reviewLoops
        ? shouldEngageReviewLoop(
            hook,
            facts as JiraEventFacts,
            payload,
            this.filterFor(hook) as JiraWebhookFilter,
          )
        : null;

    let epicClaimed = false;
    if (epicMatch !== null && this.opts.epicOrchestrations) {
      if (!this.opts.epicOrchestrations.tryClaimDispatch(hook.id, subjectKey, deliveryId)) {
        const forwarded = this.opts.epicOrchestrations.forwardHumanEventToLiveEpic(
          hook.id,
          subjectKey,
          facts as JiraEventFacts,
          payload,
          { syncLabels: isLiveWebhookDelivery },
        );
        const reason = forwarded
          ? `An epic orchestration for ${subjectKey} is already in progress; forwarded human update to the orchestrator.`
          : `An epic orchestration for ${subjectKey} is already in progress.`;
        this.closeDelivery(hook, deliveryId, 'skipped', reason);
        return accepted('skipped', deliveryId, reason);
      }
      epicClaimed = true;
    }

    let reviewLoopClaimed = false;
    if (reviewLoopPreMatch !== null && this.opts.reviewLoops) {
      if (!this.opts.reviewLoops.tryClaimDispatch(hook.id, subjectKey, deliveryId)) {
        const forwarded = this.opts.reviewLoops.forwardHumanEventToLiveLoop(
          hook.id,
          subjectKey,
          facts as JiraEventFacts,
          payload,
        );
        const reason = forwarded
          ? `A review loop for ${subjectKey} is already in progress; forwarded human update to the orchestrator.`
          : `A review loop for ${subjectKey} is already in progress.`;
        this.closeDelivery(hook, deliveryId, 'skipped', reason);
        return accepted('skipped', deliveryId, reason);
      }
      reviewLoopClaimed = true;
    }

    try {
      // 6b. Route by project/plan. An explicit map entry wins first, then a
      // confirmed cache entry, then `autoRoute` ('off' | 'suggest' | 'auto').
      const route = await this.resolveDeliveryRoute(hook, deliveryId, facts);
      if (!route.matched) {
        this.closeDelivery(hook, deliveryId, 'filtered', route.reason);
        return accepted('filtered', deliveryId, route.reason);
      }

      // 7. Caps. Counted by asking whether sessions are alive, never by a timeout.
      const cap = this.capReason(hook, deliveryId);
      if (cap !== null) {
        this.closeDelivery(hook, deliveryId, 'throttled', cap);
        return accepted('throttled', deliveryId, cap);
      }

      // PA-200: Defense-in-depth live check (excluding our own synchronous claim).
      if (
        type === 'jira' &&
        this.opts.epicOrchestrations?.hasLiveOrchestrationForWebhookIssue(
          hook.id,
          subjectKey,
          deliveryId,
        )
      ) {
        const forwarded = this.opts.epicOrchestrations.forwardHumanEventToLiveEpic(
          hook.id,
          subjectKey,
          facts as JiraEventFacts,
          payload,
          { syncLabels: isLiveWebhookDelivery },
        );
        const reason = forwarded
          ? `An epic orchestration for ${subjectKey} is already in progress; forwarded human update to the orchestrator.`
          : `An epic orchestration for ${subjectKey} is already in progress.`;
        this.closeDelivery(hook, deliveryId, 'skipped', reason);
        return accepted('skipped', deliveryId, reason);
      }

      // `skip` drops it here. `allow` and `queue` both fall through to the
      // directory gate below, and that is the whole difference between them: a
      // second delivery that would land in the *same working tree* waits there
      // (which for `per-issue` is always, since the conversation's tree is
      // reused), while two runs that each mint their own directory share nothing
      // and genuinely can proceed at once. There is deliberately no
      // conversation-scoped queue: `RunQueue` orders directories, and ordering a
      // pair of runs that contend for nothing would be ceremony.
      if (hook.overlap_policy === 'skip' && this.hasActiveRunFor(hook, conversationKey, deliveryId)) {
        const reason =
          hook.conversation_mode === 'per-issue'
            ? `A run for ${subjectKey} was still in progress.`
            : 'The previous run for this webhook was still in progress.';
        this.closeDelivery(hook, deliveryId, 'skipped', reason);
        return accepted('skipped', deliveryId, reason);
      }

      // 7a. PA-200: Epic orchestration mode (applied to the Epic issue type).
      //     Engages for approved Jira Epic deliveries carrying `agent-ready`
      //     whenever `epicOrchestration.enabled` is true — checked BEFORE PA-198
      //     `reviewLoop` AND before checking `route.hostId` so an approved Epic
      //     routed to a remote host or missing an orchestrator fails explicitly
      //     rather than falling through to PA-198 or a standard coding run.
      if (epicMatch !== null) {
        return await this.dispatchEpicOrchestration(
          hook,
          deliveryId,
          facts as JiraEventFacts,
          payload,
          route,
          epicMatch.config,
          epicMatch.reviewEnabled,
          isLiveWebhookDelivery,
        );
      }

      // 7b. PA-198: Single-ticket coding → review → rework orchestration.
      //     Engages ONLY for local Jira deliveries carrying `ai-review` (or the
      //     configured trigger label), `agent-ready`, and implementation approval.
      //     Without `ai-review` or before approval, falls straight through to the
      //     standard webhook path unchanged.
      const reviewLoop =
        (route.hostId ?? null) === null ? reviewLoopPreMatch : null;
      if (reviewLoop !== null) {
        return await this.dispatchReviewLoop(
          hook,
          deliveryId,
          facts as JiraEventFacts,
          payload,
          route,
          reviewLoop,
        );
      }

      // Release claim early if a remote route prevented local review-loop dispatch.
      if (reviewLoopClaimed) {
        this.opts.reviewLoops?.releaseDispatchClaim(hook.id, subjectKey, deliveryId);
        reviewLoopClaimed = false;
      }

      // 8. Render the prompt, and resolve the whole run, *before* the directory
      //    gate below. A queued delivery has to freeze both: `storePayloads` may
      //    be false, so the payload that produced this prompt may not exist to
      //    re-render from later, and re-resolving would re-decide the agent,
      //    model and branch from data that has since moved on. What runs in an
      //    hour is what was decided now.
      const prompt = this.renderPrompt(hook, deliveryId, payload, templateRouteKeyOf(type, facts), facts);
      const resolved = this.resolveAgent(hook, facts);
      // A Pocket Agent run has no cwd, no worktree and no branch, so there is no
      // coding spec to build and nothing for the directory gate below to key on.
      const built =
        resolved.plannerWorkspaceId !== null
          ? null
          : this.specFor(hook, facts, route.cwd);
      // PA-39: resolved alongside everything else `FrozenRun` freezes, and for
      // the same reason — a queued delivery's saved spec is "what was decided,"
      // not something to re-derive against a payload that may not even be
      // stored (`storePayloads: false`) once the queue finally lets it through.
      const directoryPolicy = this.resolveDirectoryPolicy(hook, facts);
      const normalSpec:
        | { kind: 'coding'; run: Omit<RunSpec, 'prompt'> }
        | { kind: 'pocket'; run: Omit<PocketRunSpec, 'prompt'> } =
        built !== null
          ? { kind: 'coding', run: built.spec }
          : {
              kind: 'pocket',
              run: this.pocketSpecFor(
                hook,
                facts,
                resolved.plannerWorkspaceId as string,
                resolved.model,
              ),
            };

      // 8a. PA-301: Opt-in push-session routing for `forgejo-actions` and `bamboo`.
      let ciLogFetch: FrozenCiLogFetchSpec | null = null;
      if (type === 'forgejo-actions' || type === 'bamboo') {
        const pushRouting = parsePushSessionRoutingConfig(hook.push_session_routing_json);
        if (pushRouting?.enabled === true) {
          const pushResult = await this.tryDispatchPushSessionRouting({
            hook,
            type,
            deliveryId,
            facts: facts as ForgejoActionsEventFacts | BambooEventFacts,
            subjectKey,
            route,
            prompt,
            pushRouting,
            fallback:
              normalSpec.kind === 'coding'
                ? {
                    ...normalSpec,
                    cwd: route.cwd,
                    agent: resolved.agent,
                    sharedTree: built?.sharedTree ?? null,
                    sharedBranchName: built?.sharedBranchName ?? null,
                  }
                : {
                    ...normalSpec,
                    cwd: route.cwd,
                    agent: resolved.agent,
                    sharedTree: null,
                    sharedBranchName: null,
                  },
            directoryPolicy,
          });
          if (pushResult.handled) {
            return pushResult.outcome;
          }
          ciLogFetch = pushResult.ciLogFetch;
        }
      }

      const frozen: FrozenRun = {
        subjectKey,
        prompt: prompt.text,
        cwd: route.cwd,
        agent: resolved.agent,
        spec: normalSpec,
        directoryPolicy: directoryPolicy.policy,
        skippedByLabel: directoryPolicy.skippedByLabel,
        autoRoutedReason: route.autoRoutedReason,
        hostId: route.hostId,
        sharedBranchName: built?.sharedBranchName ?? null,
        ...(ciLogFetch !== null ? { ciLogFetch } : {}),
      };
      updateWebhookDelivery(this.db, deliveryId, {
        rendered_prompt: prompt.text,
        payload_truncated: prompt.truncated ? 1 : 0,
        // Stamped here, before the directory gate is even reached, so it is
        // visible even for a delivery that fails before it would have queued —
        // the same "copied at delivery time" discipline `skip_permissions_enabled`
        // already follows.
        queue_skipped_by_label: directoryPolicy.skippedByLabel ? 1 : 0,
        ...(route.autoRoutedReason !== null ? { reason: route.autoRoutedReason } : {}),
      });
      if (directoryPolicy.skippedByLabel) {
        this.opts.logger?.info(
          { webhook: hook.id, delivery: deliveryId, subject: subjectKey },
          'webhook delivery skipped the directory queue because it carried the skip-queue label',
        );
      }

      // 9. Resuming gate + directory gate.
      //    PA-199 (Round 7 revised C1 / C2): if this `per-issue` delivery
      //    targets a session that is currently resuming (boot gate or
      //    `reactivate()` spawn window), NEVER write it into the human
      //    `session_prompt_queue` and NEVER bypass the gate even under
      //    `directoryPolicy: 'allow'` or the `skip-queue` label. Keep it as a
      //    durable queued delivery (`status: 'queued'`, `queued_spec_json`) keyed
      //    on the resuming session's working tree so it survives restarts with its
      //    full provenance and runs once the gate ends.
      const resumingTarget = this.resumingPerIssueTarget(hook, frozen);
      if (resumingTarget !== null) {
        return this.parkDelivery(
          hook,
          deliveryId,
          resumingTarget.treeRoot,
          frozen,
          this.queue.depth(resumingTarget.treeRoot) + 1,
          `Waiting for resuming session ${resumingTarget.sessionId} in ${resumingTarget.treeRoot}.`,
        );
      }

      //    Two agents in one working tree corrupt each other's work, so unless
      //    this run gets a directory of its own, it waits for whoever is mid-turn
      //    in that tree to conclude. `frozen.directoryPolicy`, not
      //    `hook.directory_policy`: the `skip-queue` label (PA-39) overrides this
      //    one delivery to `'allow'` without changing the webhook's own configured
      //    policy for every other delivery.
      const queueKey = this.queueKeyFor(hook, frozen, built?.sharedTree ?? null);
      if (queueKey !== null && frozen.directoryPolicy === 'queue') {
        const acquired = this.queue.tryAcquire(queueKey, deliveryId);
        if (!acquired.granted) {
          return this.parkDelivery(hook, deliveryId, queueKey, frozen, acquired.position);
        }
        this.heldKeys.set(deliveryId, queueKey);
      }

      const started = await this.startRun(hook, deliveryId, frozen);
      return {
        // PA-10: keyed on `started`, not on `sessionId !== null` — a Pocket Agent
        // run succeeds with no session at all, and the old test would have
        // reported every one of them as failed. PA-171: a remote dispatch a cap
        // refused is `throttled`, answered 2xx and retryable like a local one.
        status: started.started ? 'running' : started.throttled === true ? 'throttled' : 'failed',
        httpStatus: 202,
        deliveryId,
        sessionId: started.sessionId,
        ...(started.plannerChatId !== undefined ? { plannerChatId: started.plannerChatId } : {}),
        reason: started.error ?? route.autoRoutedReason,
        duplicate: false,
      };
    } finally {
      if (epicClaimed) {
        this.opts.epicOrchestrations?.releaseClaim(hook.id, subjectKey, deliveryId);
      }
      if (reviewLoopClaimed) {
        this.opts.reviewLoops?.releaseDispatchClaim(hook.id, subjectKey, deliveryId);
      }
    }
  }

  /**
   * PA-198: resolve the coding worker agent and model for a review loop.
   * Ticket `agent:` / `model:` labels override the webhook's review-loop
   * default worker; Pocket Agent labels are excluded because workers are always
   * structured coding agents.
   */
  private resolveWorkerAgentForReviewLoop(
    hook: WebhookRow,
    facts: JiraEventFacts,
    reviewLoop: JiraReviewLoopConfig,
  ): { agent: string; model: string | null } {
    let agent =
      reviewLoop.defaultWorkerAgent?.trim() ||
      (parsePocketAgentId(hook.agent) === null ? hook.agent : '');
    let model =
      reviewLoop.defaultWorkerModel?.trim() ||
      (reviewLoop.defaultWorkerAgent?.trim() ? null : hook.model) ||
      null;

    if (Array.isArray(facts.labels) && facts.labels.length > 0) {
      const codingAgents = this.opts.agents.list().map((a) => a.id);
      const customProviders = this.opts.customClaudeProviders
        .list()
        .map((p) => ({ id: p.id, name: p.name }));

      const firstPass = resolveLabelOverrides(
        facts.labels,
        codingAgents,
        [],
        undefined,
        undefined,
        customProviders,
      );
      const effectiveAgent = firstPass.agent ?? agent;

      let availableModels: { value: string; displayName?: string; resolvedModel?: string }[] = [];
      let defaultModel: string | null = null;
      if (effectiveAgent) {
        const defaults = readAgentDefaults(this.db, effectiveAgent);
        if (defaults?.models_json) {
          try {
            availableModels = JSON.parse(defaults.models_json);
          } catch {
            // ignore corrupt cached catalog
          }
        }
        defaultModel = defaults?.model ?? null;
      }

      const overrides = resolveLabelOverrides(
        facts.labels,
        codingAgents,
        [],
        availableModels,
        defaultModel,
        customProviders,
      );
      if (overrides.agent) agent = overrides.agent;
      if (overrides.model) model = overrides.model;
    }

    return { agent, model };
  }

  /**
   * PA-198: prepare worktree, worker & reviewer selection, and dispatch a
   * single-ticket review-loop orchestrator run.
   */
  private async dispatchReviewLoop(
    hook: WebhookRow,
    deliveryId: string,
    facts: JiraEventFacts,
    payload: unknown,
    route: { matched: true; cwd: string; hostId: string | null; autoRoutedReason: string | null },
    reviewLoop: JiraReviewLoopConfig,
  ): Promise<DeliveryOutcome> {
    const reviewLoops = this.opts.reviewLoops!;
    const fail = (error: string): DeliveryOutcome => {
      this.settleDelivery(deliveryId, hook.id, 'failed', error, this.now());
      return {
        status: 'failed',
        httpStatus: 202,
        deliveryId,
        sessionId: null,
        reason: error,
        duplicate: false,
      };
    };

    const rawOrch = (reviewLoop.orchestratorAgent ?? '').trim();
    const orchestratorWorkspaceId = parsePocketAgentId(rawOrch) ?? rawOrch;
    if (!orchestratorWorkspaceId || !this.opts.plannerWorkspaces.get(orchestratorWorkspaceId)) {
      return fail('Review loop orchestrator Pocket Agent no longer exists.');
    }

    const { agent: workerAgent, model: workerModel } = this.resolveWorkerAgentForReviewLoop(
      hook,
      facts,
      reviewLoop,
    );
    if (!workerAgent) {
      return fail('Review loop has no configured default worker coding agent.');
    }
    const workerProblem = structuredAgentProblem(
      this.opts.agents,
      workerAgent,
      'triggered by a webhook',
    );
    if (workerProblem !== null) {
      return fail(`Review loop worker agent invalid: ${workerProblem}`);
    }

    const selection = reviewLoops.resolveReviewerSelection(workerAgent, workerModel, reviewLoop);
    if (!selection.selectedReviewer) {
      return fail('Review loop has no configured reviewer coding agents.');
    }

    const issueKey = facts.issueKey;
    // Dispatch claim is already held synchronously by `dispatch()` (released in
    // its `finally` block). Read existing loop/session state and prepare worktree.
    const existingLoop = readReviewLoop(this.db, hook.id, issueKey);
      const cachedIssue = readWebhookIssueSession(this.db, hook.id, issueKey);
      const workersSkipPermissions =
        hook.skip_permissions === 1 && reviewLoop.workersInheritSkipPermissions === true;

      let worktreeCwd: string | null = null;
      let existingWorkerSessionId: string | null = null;
      let existingWorkerAgentSessionId: string | null = null;

      // 1. Prefer an existing per-issue coding conversation (e.g. the pre-approval
      //    plan conversation) when it belongs to the same worker agent and project.
      //    Never reuse a bypassed session when `workersInheritSkipPermissions` is off.
      if (
        cachedIssue !== null &&
        parsePocketAgentId(cachedIssue.agent ?? '') === null &&
        this.ownsConversation(cachedIssue, workerAgent, null) &&
        (cachedIssue.cwd === route.cwd || isContained(route.cwd, cachedIssue.cwd))
      ) {
        try {
          const resolved = await this.opts.workspaces.resolveWorkspacePath(cachedIssue.cwd);
          worktreeCwd = resolved;
          const cachedSession = cachedIssue.session_id
            ? this.opts.sessions.find(cachedIssue.session_id)
            : null;
          const skipMismatch =
            !workersSkipPermissions &&
            cachedIssue.session_id !== null &&
            this.opts.sessions.hasPerSessionSkipPermissions(cachedIssue.session_id);
          if (cachedSession && !skipMismatch) {
            existingWorkerSessionId = cachedIssue.session_id;
            existingWorkerAgentSessionId = cachedIssue.agent_session_id;
          }
        } catch {
          // Cached worktree was deleted; recreate below.
        }
      }

      // 2. Otherwise reuse the ticket's previous review-loop worktree if it still exists.
      if (
        worktreeCwd === null &&
        existingLoop !== null &&
        (existingLoop.worktree_cwd === route.cwd || isContained(route.cwd, existingLoop.worktree_cwd))
      ) {
        try {
          const resolved = await this.opts.workspaces.resolveWorkspacePath(existingLoop.worktree_cwd);
          worktreeCwd = resolved;
          const prevWorker =
            existingLoop.worker_agent === workerAgent && existingLoop.worker_session_id
              ? this.opts.sessions.find(existingLoop.worker_session_id)
              : null;
          const skipMismatch =
            !workersSkipPermissions &&
            existingLoop.worker_session_id !== null &&
            this.opts.sessions.hasPerSessionSkipPermissions(existingLoop.worker_session_id);
          if (prevWorker && !skipMismatch) {
            existingWorkerSessionId = existingLoop.worker_session_id;
            existingWorkerAgentSessionId = existingLoop.worker_agent_session_id;
          }
        } catch {
          // Previous worktree was deleted; recreate below.
        }
      }

      // 3. Create or resolve the worktree exactly as a standard coding delivery does.
      if (worktreeCwd === null) {
        let projectCwd: string;
        try {
          projectCwd = await this.opts.workspaces.resolveWorkspacePath(route.cwd);
        } catch (err) {
          if (err instanceof WorkspaceError) return fail(err.message);
          throw err;
        }

        if (hook.worktree_mode === 'new-branch') {
          const componentBranch = resolveComponentBranchName(facts.component);
          const branchName =
            componentBranch ?? mintBranchName(`${hook.name}-${issueKey}`, 'UTC', this.now(), 'webhook');
          try {
            const created = await this.opts.worktrees.create({
              projectCwd,
              branchMode: 'new',
              branchName,
              reuseExisting: true,
            });
            worktreeCwd = created.cwd;
          } catch (err) {
            if (err instanceof WorktreeError) return fail(`Could not create a worktree: ${err.message}`);
            throw err;
          }
        } else if (hook.worktree_mode === 'current-branch') {
          try {
            const created = await this.opts.worktrees.create({
              projectCwd,
              branchMode: 'current',
            });
            worktreeCwd = created.cwd;
          } catch (err) {
            if (err instanceof WorktreeError) return fail(`Could not create a worktree: ${err.message}`);
            throw err;
          }
        } else {
          worktreeCwd = projectCwd;
        }
      }

      const maxRounds = reviewLoop.maxRounds;
      const maxActions = (maxRounds + 1) * 2;
      const prompt = buildReviewLoopOrchestratorPrompt({
        hook,
        deliveryId,
        payload,
        reviewLoop,
        worktreeCwd,
        workerAgent,
        workerModel,
        workerEffectiveModel: selection.workerEffectiveModel,
        workerFamily: selection.workerFamily,
        existingWorkerSessionId,
        selectedReviewer: selection.selectedReviewer,
        configuredReviewers: selection.configuredReviewers,
        round: 0,
        maxRounds,
        actionsUsed: 0,
        maxActions,
      });

      const directoryPolicy = this.resolveDirectoryPolicy(hook, facts);
      const orchestratorAgentId = pocketAgentId(orchestratorWorkspaceId);
      const title = clampTitle(
        facts.summary ? `[${issueKey}] Review Loop · ${facts.summary}` : `${hook.name} · ${issueKey}`,
      );

      const frozen: FrozenRun = {
        subjectKey: issueKey,
        prompt: prompt.text,
        cwd: worktreeCwd,
        agent: orchestratorAgentId,
        spec: {
          kind: 'review-loop',
          run: {
            orchestratorWorkspaceId,
            orchestratorModel: reviewLoop.orchestratorModel?.trim() || null,
            workerAgent,
            workerModel,
            worktreeCwd,
            existingWorkerSessionId,
            existingWorkerAgentSessionId,
            title,
            skipPermissions: hook.skip_permissions === 1,
            reviewLoop,
            initialLabels: [...facts.labels],
          },
        },
        directoryPolicy: directoryPolicy.policy,
        skippedByLabel: directoryPolicy.skippedByLabel,
        autoRoutedReason: route.autoRoutedReason,
        hostId: null,
      };

      updateWebhookDelivery(this.db, deliveryId, {
        agent: orchestratorAgentId,
        cwd: worktreeCwd,
        rendered_prompt: prompt.text,
        payload_truncated: prompt.truncated ? 1 : 0,
        queue_skipped_by_label: directoryPolicy.skippedByLabel ? 1 : 0,
        ...(route.autoRoutedReason !== null ? { reason: route.autoRoutedReason } : {}),
      });

      const resumingTarget = this.resumingPerIssueTarget(hook, frozen);
      if (resumingTarget !== null) {
        return this.parkDelivery(
          hook,
          deliveryId,
          resumingTarget.treeRoot,
          frozen,
          this.queue.depth(resumingTarget.treeRoot) + 1,
          `Waiting for resuming session ${resumingTarget.sessionId} in ${resumingTarget.treeRoot}.`,
        );
      }

      const queueKey = treeRootOf(worktreeCwd);
      if (frozen.directoryPolicy === 'queue') {
        const acquired = this.queue.tryAcquire(queueKey, deliveryId);
        if (!acquired.granted) {
          return this.parkDelivery(hook, deliveryId, queueKey, frozen, acquired.position);
        }
        this.heldKeys.set(deliveryId, queueKey);
      }

      const started = await this.startRun(hook, deliveryId, frozen);
      this.releaseTree(deliveryId);
      return {
        status: started.started ? 'running' : 'failed',
        httpStatus: 202,
        deliveryId,
        sessionId: null,
        ...(started.plannerChatId !== undefined ? { plannerChatId: started.plannerChatId } : {}),
        reason: started.error ?? route.autoRoutedReason,
        duplicate: false,
      };
  }

  /**
   * PA-198: start (or reset and resume) the orchestrator Pocket Agent chat for
   * a review-loop delivery.
   */
  private async startReviewLoopRun(
    hook: WebhookRow,
    deliveryId: string,
    frozen: FrozenRun,
    startedAt: number,
  ): Promise<{ started: boolean; sessionId: string | null; plannerChatId?: string; error: string | null }> {
    const reviewLoops = this.opts.reviewLoops;
    if (!reviewLoops || frozen.spec.kind !== 'review-loop') {
      const msg = 'Review-loop orchestration is not available on this server.';
      this.settleDelivery(deliveryId, hook.id, 'failed', msg, startedAt);
      return { started: false, sessionId: null, error: msg };
    }
    const run = frozen.spec.run;
    const fail = (error: string): { started: false; sessionId: null; error: string } => {
      this.settleDelivery(deliveryId, hook.id, 'failed', error, startedAt);
      return { started: false, sessionId: null, error };
    };

    const existingLoop = readReviewLoop(this.db, hook.id, frozen.subjectKey);
    if (existingLoop && reviewLoops.isLoopLive(existingLoop)) {
      return fail(`Review loop for ${frozen.subjectKey} is already live and cannot be reset.`);
    }
    const existingChat =
      existingLoop?.orchestrator_chat_id
        ? this.opts.plannerChats.get(existingLoop.orchestrator_chat_id)
        : null;
    const reusableChat =
      existingChat !== null && existingChat.workspaceId === run.orchestratorWorkspaceId
        ? existingChat
        : null;

    const unattendedProblem =
      this.opts.plannerChats.checkUnattendedModel?.({
        workspaceId: run.orchestratorWorkspaceId,
        modelId: run.orchestratorModel,
        chatId: reusableChat?.id ?? null,
        noun: 'triggered by a webhook',
      }) ?? null;
    if (unattendedProblem !== null) {
      return fail(unattendedProblem);
    }

    let chat = reusableChat;
    if (chat !== null) {
      this.opts.plannerChats.setSkipToolApprovals(chat.id, run.skipPermissions);
    } else {
      try {
        chat = this.opts.plannerChats.create({
          workspaceId: run.orchestratorWorkspaceId,
          title: run.title,
          ...(run.orchestratorModel ? { modelId: run.orchestratorModel } : {}),
          skipToolApprovals: run.skipPermissions,
        });
      } catch (err) {
        if (err instanceof PlannerChatError) {
          return fail(
            err.code === 'not_found'
              ? 'The review-loop orchestrator Pocket Agent no longer exists.'
              : err.message,
          );
        }
        throw err;
      }
    }

    // Write the `review_loops` ledger row BEFORE starting the orchestrator's
    // turn so `toolsFor` immediately restricts its tool subset and
    // `get_review_loop` immediately returns the authoritative state.
    try {
      reviewLoops.openOrResetLoop({
        hook,
        reviewLoop: run.reviewLoop,
        issueKey: frozen.subjectKey,
        orchestratorChatId: chat.id,
        worktreeCwd: run.worktreeCwd,
        workerSessionId: run.existingWorkerSessionId,
        workerAgentSessionId: run.existingWorkerAgentSessionId,
        workerAgent: run.workerAgent,
        workerModel: run.workerModel,
        deliveryId,
        ...(run.initialLabels ? { initialLabels: run.initialLabels } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return fail(msg);
    }

    updateWebhookDelivery(this.db, deliveryId, {
      status: 'running',
      planner_chat_id: chat.id,
      cwd: run.worktreeCwd,
      skip_permissions_enabled: run.skipPermissions ? 1 : 0,
    });
    updateWebhook(this.db, hook.id, {
      last_delivery_at: startedAt,
      last_delivery_status: 'running',
      last_error: null,
    });

    // Release the RunQueue start-window grant now: the orchestrator itself does
    // not occupy the working tree; the worker and reviewer subagents acquire
    // occupancy via `busyTreeRoots()` while mid-turn.
    this.releaseTree(deliveryId);

    const chatId = chat.id;
    const turn = this.opts.plannerChats.sendMessage(chatId, frozen.prompt, {
      ...(run.orchestratorModel ? { modelId: run.orchestratorModel } : {}),
      origin: 'webhook',
      webhookDeliveryId: deliveryId,
    });

    let first: IteratorResult<unknown, unknown>;
    try {
      first = await turn.next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PlannerChatError && err.code === 'busy') {
        // Never kill an already-busy live orchestrator loop on a busy collision.
        return fail(msg);
      }
      reviewLoops.onOrchestratorChatFailed(chatId, msg);
      return { started: false, sessionId: null, plannerChatId: chatId, error: msg };
    }

    if (!first.done) {
      void (async () => {
        try {
          for await (const _event of turn) {
            // drained — events flow to observers and ReviewLoopService hooks
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          reviewLoops.onOrchestratorChatFailed(chatId, msg);
        }
      })();
    }

    return { started: true, sessionId: null, plannerChatId: chatId, error: null };
  }

  /**
   * PA-200: prepare the epic worktree (new-branch, branch minted strictly from
   * the validated epic key) and dispatch an epic orchestration run.
   */
  private async dispatchEpicOrchestration(
    hook: WebhookRow,
    deliveryId: string,
    facts: JiraEventFacts,
    payload: unknown,
    route: { matched: true; cwd: string; hostId: string | null; autoRoutedReason: string | null },
    epicConfig: JiraEpicOrchestrationConfig,
    reviewEnabled: boolean,
    isLiveWebhookDelivery = true,
  ): Promise<DeliveryOutcome> {
    const epicOrchestrations = this.opts.epicOrchestrations!;
    const fail = (error: string): DeliveryOutcome => {
      this.settleDelivery(deliveryId, hook.id, 'failed', error, this.now());
      return {
        status: 'failed',
        httpStatus: 202,
        deliveryId,
        sessionId: null,
        reason: error,
        duplicate: false,
      };
    };

    if ((route.hostId ?? null) !== null) {
      return fail(
        'Epic orchestration is not supported for remote hosts; move the project mapping to this server or disable epic orchestration.',
      );
    }

    const epicKey = facts.issueKey;
    if (epicOrchestrations.hasLiveOrchestrationForWebhookIssue(hook.id, epicKey, deliveryId)) {
      const forwarded = epicOrchestrations.forwardHumanEventToLiveEpic(
        hook.id,
        epicKey,
        facts,
        payload,
        { syncLabels: isLiveWebhookDelivery },
      );
      const reason = forwarded
        ? `An epic orchestration for ${epicKey} is already in progress; forwarded human update to the orchestrator.`
        : `An epic orchestration for ${epicKey} is already in progress.`;
      this.closeDelivery(hook, deliveryId, 'skipped', reason);
      return accepted('skipped', deliveryId, reason);
    }

    const rawOrch = (epicConfig.orchestratorAgent ?? '').trim();
    const orchestratorWorkspaceId = parsePocketAgentId(rawOrch) ?? rawOrch;
    if (!orchestratorWorkspaceId || !this.opts.plannerWorkspaces.get(orchestratorWorkspaceId)) {
      return fail('Epic orchestration orchestrator Pocket Agent is missing or no longer exists.');
    }

    const defaultWorkerAgent =
      epicConfig.defaultWorkerAgent?.trim() ||
      (parsePocketAgentId(hook.agent) === null ? hook.agent : '');
    const defaultWorkerModel =
      epicConfig.defaultWorkerModel?.trim() ||
      (epicConfig.defaultWorkerAgent?.trim() ? null : hook.model) ||
      null;
    if (!defaultWorkerAgent) {
      return fail('Epic orchestration has no configured default worker coding agent.');
    }
    const workerProblem = structuredAgentProblem(
      this.opts.agents,
      defaultWorkerAgent,
      'triggered by a webhook',
    );
    if (workerProblem !== null) {
      return fail(`Epic orchestration default worker agent invalid: ${workerProblem}`);
    }

    if (reviewEnabled && epicConfig.reviewers.length === 0) {
      return fail(
        'Epic has ai-review enabled, but epic orchestration has no configured reviewer coding agents.',
      );
    }

    const branchName = mintEpicBranchName(epicKey);
    const existingEpic = readEpicOrchestration(this.db, hook.id, epicKey);

    let worktreeCwd: string | null = null;
    let effectiveBranchName = branchName;
    let baseCommit: string | null = null;

    // 1. Reuse the epic's previous worktree if it still exists inside `route.cwd`.
    //    ALWAYS re-capture `baseCommit` from current HEAD when starting a new run
    //    so commits from a previous run on the same branch are never re-attributed.
    if (
      existingEpic !== null &&
      (existingEpic.worktree_cwd === route.cwd || isContained(route.cwd, existingEpic.worktree_cwd))
    ) {
      try {
        worktreeCwd = await this.opts.workspaces.resolveWorkspacePath(existingEpic.worktree_cwd);
        effectiveBranchName = existingEpic.branch_name || branchName;
        baseCommit = await captureWorktreeHead(worktreeCwd);
      } catch {
        // Previous worktree was deleted; recreate below.
      }
    }

    // 2. Otherwise always create a `new-branch` worktree minted from `epicKey`.
    if (worktreeCwd === null) {
      let projectCwd: string;
      try {
        projectCwd = await this.opts.workspaces.resolveWorkspacePath(route.cwd);
      } catch (err) {
        if (err instanceof WorkspaceError) return fail(err.message);
        throw err;
      }
      try {
        const created = await this.opts.worktrees.create({
          projectCwd,
          branchMode: 'new',
          branchName,
          reuseExisting: true,
        });
        worktreeCwd = created.cwd;
        effectiveBranchName = created.branch;
        baseCommit = await captureWorktreeHead(worktreeCwd);
      } catch (err) {
        if (err instanceof WorktreeError) {
          return fail(`Could not create epic worktree: ${err.message}`);
        }
        throw err;
      }
    }

    const directoryPolicy = this.resolveDirectoryPolicy(hook, facts);
    const orchestratorAgentId = pocketAgentId(orchestratorWorkspaceId);
    const title = clampTitle(
      facts.summary ? `[${epicKey}] Epic Orchestration · ${facts.summary}` : `${hook.name} · ${epicKey}`,
    );

    const frozen: FrozenRun = {
      subjectKey: epicKey,
      // Prompt is rendered AFTER server-side Jira child prefetch in
      // `startEpicOrchestrationRun` so verified runs never tell the model to
      // call `setPlan` and include the exact post-prefetch action budget.
      prompt: '',
      cwd: worktreeCwd,
      agent: orchestratorAgentId,
      spec: {
        kind: 'epic-orchestration',
        run: {
          orchestratorWorkspaceId,
          orchestratorModel: epicConfig.orchestratorModel?.trim() || null,
          defaultWorkerAgent,
          defaultWorkerModel,
          worktreeCwd,
          branchName: effectiveBranchName,
          baseCommit,
          reviewEnabled,
          title,
          skipPermissions: hook.skip_permissions === 1,
          epicConfig,
          initialLabels: [...facts.labels],
          payload,
        },
      },
      directoryPolicy: directoryPolicy.policy,
      skippedByLabel: directoryPolicy.skippedByLabel,
      autoRoutedReason: route.autoRoutedReason,
      hostId: null,
    };

    updateWebhookDelivery(this.db, deliveryId, {
      agent: orchestratorAgentId,
      cwd: worktreeCwd,
      queue_skipped_by_label: directoryPolicy.skippedByLabel ? 1 : 0,
      ...(route.autoRoutedReason !== null ? { reason: route.autoRoutedReason } : {}),
    });

    const queueKey = treeRootOf(worktreeCwd);
    if (frozen.directoryPolicy === 'queue') {
      const acquired = this.queue.tryAcquire(queueKey, deliveryId);
      if (!acquired.granted) {
        return this.parkDelivery(hook, deliveryId, queueKey, frozen, acquired.position);
      }
      this.heldKeys.set(deliveryId, queueKey);
    }

    const started = await this.startRun(hook, deliveryId, frozen);
    this.releaseTree(deliveryId);
    const finalRow = readWebhookDelivery(this.db, deliveryId);
    const outcomeStatus =
      started.started && finalRow?.status === 'succeeded'
        ? 'succeeded'
        : started.started
          ? 'running'
          : 'failed';
    return {
      status: outcomeStatus,
      httpStatus: 202,
      deliveryId,
      sessionId: null,
      ...(started.plannerChatId !== undefined ? { plannerChatId: started.plannerChatId } : {}),
      reason: started.error ?? finalRow?.reason ?? route.autoRoutedReason,
      duplicate: false,
    };
  }

  /**
   * PA-200: start (or reset and resume) the orchestrator Pocket Agent chat for
   * an epic orchestration delivery.
   */
  private async startEpicOrchestrationRun(
    hook: WebhookRow,
    deliveryId: string,
    frozen: FrozenRun,
    startedAt: number,
  ): Promise<{ started: boolean; sessionId: string | null; plannerChatId?: string; error: string | null }> {
    const epicOrchestrations = this.opts.epicOrchestrations;
    if (!epicOrchestrations || frozen.spec.kind !== 'epic-orchestration') {
      const msg = 'Epic orchestration is not available on this server.';
      this.settleDelivery(deliveryId, hook.id, 'failed', msg, startedAt);
      return { started: false, sessionId: null, error: msg };
    }
    const run = frozen.spec.run;
    const fail = (error: string): { started: false; sessionId: null; error: string } => {
      this.settleDelivery(deliveryId, hook.id, 'failed', error, startedAt);
      return { started: false, sessionId: null, error };
    };

    const existingEpic = readEpicOrchestration(this.db, hook.id, frozen.subjectKey);
    const existingChat =
      existingEpic?.orchestrator_chat_id
        ? this.opts.plannerChats.get(existingEpic.orchestrator_chat_id)
        : null;
    const reusableChat =
      existingChat !== null && existingChat.workspaceId === run.orchestratorWorkspaceId
        ? existingChat
        : null;

    const unattendedProblem =
      this.opts.plannerChats.checkUnattendedModel?.({
        workspaceId: run.orchestratorWorkspaceId,
        modelId: run.orchestratorModel,
        chatId: reusableChat?.id ?? null,
        noun: 'triggered by a webhook',
      }) ?? null;
    if (unattendedProblem !== null) {
      return fail(unattendedProblem);
    }

    let chat = reusableChat;
    if (chat !== null) {
      this.opts.plannerChats.setSkipToolApprovals(chat.id, run.skipPermissions);
    } else {
      try {
        chat = this.opts.plannerChats.create({
          workspaceId: run.orchestratorWorkspaceId,
          title: run.title,
          ...(run.orchestratorModel ? { modelId: run.orchestratorModel } : {}),
          skipToolApprovals: run.skipPermissions,
        });
      } catch (err) {
        if (err instanceof PlannerChatError) {
          return fail(
            err.code === 'not_found'
              ? 'The epic orchestrator Pocket Agent no longer exists.'
              : err.message,
          );
        }
        throw err;
      }
    }

    // Write the `epic_orchestrations` ledger row BEFORE starting the turn so
    // `toolsFor` exposes `get_epic_ledger` / `update_epic_ledger` and restricts
    // the tool subset immediately.
    let opened;
    try {
      opened = epicOrchestrations.openOrResetOrchestration({
        hook,
        epicConfig: run.epicConfig,
        epicKey: frozen.subjectKey,
        orchestratorChatId: chat.id,
        worktreeCwd: run.worktreeCwd,
        branchName: run.branchName,
        baseCommit: run.baseCommit,
        reviewEnabled: run.reviewEnabled,
        defaultWorkerAgent: run.defaultWorkerAgent,
        defaultWorkerModel: run.defaultWorkerModel,
        deliveryId,
        ...(run.initialLabels ? { initialLabels: run.initialLabels } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return fail(msg);
    }

    // Server-side Jira child prefetch (when Jira MCP is available) populates
    // authoritative child keys, `agent-ready` labels, `Done` statuses, and
    // `"is blocked by"` links BEFORE Turn 1 begins and BEFORE the orchestrator
    // prompt is built.
    const prefetch = await epicOrchestrations.prefetchChildrenFromJira({
      orchestrationId: opened.id,
      orchestratorWorkspaceId: run.orchestratorWorkspaceId,
      epicKey: frozen.subjectKey,
      epicConfig: run.epicConfig,
    });

    if (prefetch.mode === 'truncated_error') {
      await this.opts.plannerChats
        .appendNotice(chat.id, 'error', prefetch.reason)
        .catch(() => undefined);
      updateWebhookDelivery(this.db, deliveryId, {
        planner_chat_id: chat.id,
        cwd: run.worktreeCwd,
        skip_permissions_enabled: run.skipPermissions ? 1 : 0,
      });
      epicOrchestrations.onOrchestratorChatFailed(chat.id, prefetch.reason);
      this.releaseTree(deliveryId);
      return { started: false, sessionId: null, plannerChatId: chat.id, error: prefetch.reason };
    }

    if (prefetch.mode === 'empty_error') {
      await this.opts.plannerChats
        .appendNotice(chat.id, 'error', prefetch.reason)
        .catch(() => undefined);
      updateWebhookDelivery(this.db, deliveryId, {
        planner_chat_id: chat.id,
        cwd: run.worktreeCwd,
        skip_permissions_enabled: run.skipPermissions ? 1 : 0,
      });
      this.settleDelivery(deliveryId, hook.id, 'failed', prefetch.reason, startedAt);
      this.releaseTree(deliveryId);
      return { started: false, sessionId: null, plannerChatId: chat.id, error: prefetch.reason };
    }

    let deliveryNote: string | null = null;
    if (prefetch.mode === 'unverified') {
      const noteNonce = crypto.randomBytes(8).toString('hex');
      const fencedReason = `<<<UNTRUSTED prefetch.note ${noteNonce}>>>\n${prefetch.reason}\n<<<END ${noteNonce}>>>`;
      deliveryNote = `Unverified epic orchestration mode (model-supplied child plan; Jira writes scoped to ${frozen.subjectKey} only): ${prefetch.reason}`;
      await this.opts.plannerChats
        .appendNotice(
          chat.id,
          'warn',
          `Unverified epic orchestration mode (model-supplied child plan; Jira writes scoped to ${frozen.subjectKey} only):\n${fencedReason}`,
        )
        .catch(() => undefined);
    } else if (prefetch.mode === 'verified' && prefetch.externallyBlocked.length > 0) {
      const summary = prefetch.externallyBlocked
        .map((b) => `${b.childKey} (blocked by ${b.blockers.join(', ')})`)
        .join('; ');
      await this.opts.plannerChats
        .appendNotice(
          chat.id,
          'info',
          `Externally blocked children detected on ${frozen.subjectKey}: ${summary}. They will not be dispatched; independent children will proceed.`,
        )
        .catch(() => undefined);
    }

    // Build the orchestrator prompt AFTER prefetch so verified runs tell the
    // model NOT to call `setPlan` and include the authoritative post-prefetch
    // action budget and mode.
    const postPrefetchRow = readEpicOrchestrationById(this.db, opened.id) ?? opened;
    const defaultWorkerEffectiveModel = epicOrchestrations.resolveEffectiveCodingModel(
      run.defaultWorkerAgent,
      run.defaultWorkerModel,
    );
    const configuredReviewers = epicOrchestrations.resolveConfiguredReviewers(run.epicConfig);
    const builtPrompt =
      run.payload !== undefined
        ? buildEpicOrchestratorPrompt({
            hook,
            deliveryId,
            payload: run.payload,
            epicConfig: run.epicConfig,
            epicKey: frozen.subjectKey,
            worktreeCwd: run.worktreeCwd,
            branchName: run.branchName,
            reviewEnabled: postPrefetchRow.review_enabled === 1,
            defaultWorkerAgent: run.defaultWorkerAgent,
            defaultWorkerModel: run.defaultWorkerModel,
            defaultWorkerEffectiveModel,
            configuredReviewers,
            round: postPrefetchRow.round,
            maxRounds: postPrefetchRow.max_rounds,
            actionsUsed: postPrefetchRow.actions_used,
            maxActions: postPrefetchRow.max_actions,
            jiraVerified: prefetch.mode === 'verified',
            prefetchedChildrenCount: prefetch.mode === 'verified' ? prefetch.childrenCount : 0,
            prefetchNote: prefetch.mode === 'unverified' ? prefetch.reason : null,
            ...(prefetch.mode === 'verified' && prefetch.externallyBlocked.length > 0
              ? { externallyBlocked: prefetch.externallyBlocked }
              : {}),
          })
        : { text: frozen.prompt, truncated: false };

    updateWebhookDelivery(this.db, deliveryId, {
      status: 'running',
      planner_chat_id: chat.id,
      cwd: run.worktreeCwd,
      rendered_prompt: builtPrompt.text,
      payload_truncated: builtPrompt.truncated ? 1 : 0,
      skip_permissions_enabled: run.skipPermissions ? 1 : 0,
      ...(deliveryNote !== null ? { reason: deliveryNote } : {}),
    });
    updateWebhook(this.db, hook.id, {
      last_delivery_at: startedAt,
      last_delivery_status: 'running',
      last_error: null,
    });

    // Release the RunQueue start-window grant: the orchestrator itself runs in
    // its own Pocket Agent workspace; only workers and the reviewer occupy the
    // epic worktree via `busyTreeRoots()`.
    this.releaseTree(deliveryId);

    const chatId = chat.id;
    const turn = this.opts.plannerChats.sendMessage(chatId, builtPrompt.text, {
      ...(run.orchestratorModel ? { modelId: run.orchestratorModel } : {}),
      origin: 'webhook',
      webhookDeliveryId: deliveryId,
    });

    let first: IteratorResult<unknown, unknown>;
    try {
      first = await turn.next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PlannerChatError && err.code === 'busy') {
        // Never kill an already-busy live epic orchestration on a busy collision.
        return fail(msg);
      }
      epicOrchestrations.onOrchestratorChatFailed(chatId, msg);
      return { started: false, sessionId: null, plannerChatId: chatId, error: msg };
    }

    if (!first.done) {
      void (async () => {
        try {
          for await (const _event of turn) {
            // drained — events flow to observers and EpicOrchestrationService hooks
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          epicOrchestrations.onOrchestratorChatFailed(chatId, msg);
        }
      })();
    }

    return { started: true, sessionId: null, plannerChatId: chatId, error: null };
  }

  /**
   * PA-170: resolve a delivery's target project directory with precedence:
   * 1. Explicit `projectMap` / `planMap` entry
   * 2. Confirmed `webhook_route_cache` entry
   * 3. `autoRoute` policy (`'off' | 'suggest' | 'auto'`) over unconfirmed
   *    cache entries (running first-time detection if not yet cached).
   */
  private async resolveDeliveryRoute(
    hook: WebhookRow,
    deliveryId: string,
    facts: AnyEventFacts,
  ): Promise<
    | { matched: true; cwd: string; hostId: string | null; autoRoutedReason: string | null }
    | { matched: false; reason: string }
  > {
    const routed = await this.resolveDeliveryRouteLocal(hook, deliveryId, facts);
    if (!routed.matched) return routed;
    return { ...routed, hostId: this.hostForRoute(hook, routeKeyOf(hook.type as WebhookType, facts), routed.cwd) };
  }

  /**
   * PA-171: which host a matched route runs on.
   *
   * An explicit map row carries its own `hostId`; a route that landed on the
   * webhook's own `cwd` carries the webhook's top-level `host_id`; anything the
   * PA-170 cache or detection supplied is local, because detection only ever
   * looks at this machine's folders. A host equal to this server's own id on
   * the Hub is local too — normalised at the route, and again here for a
   * webhook saved before routing was set up.
   */
  private hostForRoute(hook: WebhookRow, rawKey: string | null, cwd: string): string | null {
    const key = rawKey?.toUpperCase() ?? null;
    const map = this.routeMapFor(hook) as {
      projectKey?: string;
      planKey?: string;
      repo?: string;
      cwd: string;
      hostId?: string;
    }[];
    let hostId: string | null = null;
    const row =
      key === null
        ? undefined
        : map.find((e) => (e.projectKey ?? e.planKey ?? e.repo ?? '').trim().toUpperCase() === key);
    if (row !== undefined) hostId = row.hostId ?? null;
    else if (cwd === hook.cwd) hostId = hook.host_id ?? null;
    if (hostId !== null && hostId === this.opts.webhookRouting?.selfHostId()) return null;
    return hostId;
  }

  private async resolveDeliveryRouteLocal(
    hook: WebhookRow,
    deliveryId: string,
    facts: AnyEventFacts,
  ): Promise<
    | { matched: true; cwd: string; autoRoutedReason: string | null }
    | { matched: false; reason: string }
  > {
    const type = hook.type as WebhookType;
    const routeKey = routeKeyOf(type, facts)?.toUpperCase() ?? null;
    const explicitMap = this.routeMapFor(hook);
    const autoRoute = (hook.auto_route ?? 'off') as WebhookAutoRoute;

    // 1. Precedence 1: an explicit projectMap / planMap / repoMap row always wins.
    if (routeKey !== null && explicitMap.length > 0) {
      const hit =
        type === 'bamboo'
          ? (explicitMap as BambooPlanMapEntry[]).find(
              (e) => e.planKey.trim().toUpperCase() === routeKey,
            )
          : type === 'forgejo-actions' || type === 'forgejo-issue'
            ? (explicitMap as ForgejoRepoMapEntry[]).find(
                (e) => e.repo.trim().toUpperCase() === routeKey,
              )
            : (explicitMap as JiraProjectMapEntry[]).find(
                (e) => e.projectKey.trim().toUpperCase() === routeKey,
              );
      if (hit !== undefined) {
        return { matched: true, cwd: hit.cwd, autoRoutedReason: null };
      }
    }

    // Validate cached entries for this webhook (invalidates entries whose cwd
    // left workspaces or whose .git/config remote changed).
    validateAndPruneRouteCacheSync(this.db, this.opts.workspaces, hook.id);

    // 2. Precedence 2: a confirmed cache entry wins over unconfirmed policy.
    if (routeKey !== null) {
      const existingCache = readWebhookRouteCacheEntry(this.db, hook.id, routeKey);
      if (
        existingCache !== null &&
        existingCache.confirmed_at !== null &&
        existingCache.dismissed_at === null
      ) {
        return { matched: true, cwd: existingCache.cwd, autoRoutedReason: null };
      }
    }

    // 3. When autoRoute is 'off', use the classic static map behaviour.
    if (autoRoute === 'off' || routeKey === null) {
      const staticRoute =
        type === 'bamboo'
          ? resolvePlanRoute(
              explicitMap as { planKey: string; cwd: string }[],
              hook.cwd,
              routeKey,
            )
          : type === 'forgejo-actions' || type === 'forgejo-issue'
            ? resolveForgejoRepoRoute(
                explicitMap as { repo: string; cwd: string }[],
                hook.cwd,
                routeKeyOf(type, facts),
              )
            : resolveProjectRoute(
                explicitMap as { projectKey: string; cwd: string }[],
                hook.cwd,
                routeKey,
              );
      if (!staticRoute.matched && routeKey !== null) {
        const existing = readWebhookRouteCacheEntry(this.db, hook.id, routeKey);
        if (existing === null) {
          const bambooRepo =
            type === 'bamboo' ? ((facts as BambooEventFacts).repositoryUrl ?? null) : null;
          const forgejoRepos =
            type === 'forgejo-actions' || type === 'forgejo-issue'
              ? (facts as ForgejoActionsEventFacts | ForgejoIssueEventFacts).repositoryUrls
              : null;
          setImmediate(() => {
            if (this.stopped) return;
            void detectRouteForKey({
              db: this.db,
              workspaces: this.opts.workspaces,
              hook,
              routeKey,
              bambooRepositoryUrl: bambooRepo,
              forgejoRepositoryUrls: forgejoRepos,
              now: this.now(),
            }).catch(() => {});
          });
        }
      }
      return staticRoute.matched
        ? { matched: true, cwd: staticRoute.cwd, autoRoutedReason: null }
        : { matched: false, reason: staticRoute.reason };
    }

    // 4. autoRoute is 'suggest' or 'auto', and routeKey is not in explicitMap.
    const bambooRepoUrl =
      type === 'bamboo' ? ((facts as BambooEventFacts).repositoryUrl ?? null) : null;
    const forgejoRepoUrls =
      type === 'forgejo-actions' || type === 'forgejo-issue'
        ? (facts as ForgejoActionsEventFacts | ForgejoIssueEventFacts).repositoryUrls
        : null;
    let cached = readWebhookRouteCacheEntry(this.db, hook.id, routeKey);
    if (
      cached === null ||
      (bambooRepoUrl !== null && cached.source !== 'git-history') ||
      (forgejoRepoUrls !== null && forgejoRepoUrls.length > 0 && cached.source !== 'git-history')
    ) {
      cached = await detectRouteForKey({
        db: this.db,
        workspaces: this.opts.workspaces,
        hook,
        routeKey,
        bambooRepositoryUrl: bambooRepoUrl,
        forgejoRepositoryUrls: forgejoRepoUrls,
        now: this.now(),
      });
    }

    // Single-folder backward compatibility: when no explicit map entries exist,
    // `hook.cwd` is set, and no git-history / multi-folder candidate was
    // detected (or the only detected entry is a `history` echo of `hook.cwd`
    // itself), route to `hook.cwd` as a single-project webhook.
    if (
      explicitMap.length === 0 &&
      hook.cwd.trim() !== '' &&
      (cached === null || (cached.source === 'history' && cached.cwd === hook.cwd))
    ) {
      const candidates = await discoverCandidateRepos(this.opts.workspaces);
      if (
        candidates.length === 0 ||
        (candidates.length === 1 && candidates[0]?.cwd === hook.cwd)
      ) {
        return { matched: true, cwd: hook.cwd, autoRoutedReason: null };
      }
    }

    const activeSuggestion =
      cached !== null && cached.dismissed_at === null ? cached : null;

    if (
      autoRoute === 'auto' &&
      activeSuggestion !== null &&
      activeSuggestion.confidence === 'unambiguous'
    ) {
      const label = this.opts.workspaces.labelFor(activeSuggestion.cwd);
      const autoRoutedReason = `auto-routed via ${activeSuggestion.source}: ${label} (${activeSuggestion.evidence})`;
      this.opts.logger?.info(
        {
          webhook: hook.id,
          delivery: deliveryId,
          routeKey,
          cwd: activeSuggestion.cwd,
          source: activeSuggestion.source,
          action: 'route_auto',
        },
        'webhook delivery auto-routed from cached route detection',
      );
      return {
        matched: true,
        cwd: activeSuggestion.cwd,
        autoRoutedReason,
      };
    }

    // Suggest mode (or fallback from 'auto' when confidence is 'ambiguous' or no match).
    if (activeSuggestion !== null) {
      const label = this.opts.workspaces.labelFor(activeSuggestion.cwd);
      return {
        matched: false,
        reason: `no mapping for ${routeKey}; suggested ${label} (${activeSuggestion.evidence})`,
      };
    }

    if (explicitMap.length > 0) {
      const fallback =
        type === 'bamboo'
          ? resolvePlanRoute(
              explicitMap as { planKey: string; cwd: string }[],
              hook.cwd,
              routeKey,
            )
          : type === 'forgejo-actions' || type === 'forgejo-issue'
            ? resolveForgejoRepoRoute(
                explicitMap as { repo: string; cwd: string }[],
                hook.cwd,
                routeKeyOf(type, facts),
              )
            : resolveProjectRoute(
                explicitMap as { projectKey: string; cwd: string }[],
                hook.cwd,
                routeKey,
              );
      if (!fallback.matched) return fallback;
    }

    return {
      matched: false,
      reason: `no mapping for ${routeKey}; no workspace repository matched.`,
    };
  }

  /**
   * The working tree this delivery would occupy, or null if it gets its own.
   *
   * `per-issue` is checked first and wins: when an issue already has a
   * conversation in a directory, *that* directory is where the run goes,
   * whatever the worktree mode would otherwise have minted.
   */
  private queueKeyFor(
    hook: WebhookRow,
    frozen: FrozenRun,
    sharedTree: string | null,
  ): string | null {
    // A Pocket Agent run occupies no working tree: its workspace is app-owned
    // planner scratch space, it creates no worktree and no session, and this
    // queue's whole notion of "busy" is a session mid-turn in a checkout. It
    // therefore takes no key — the same rule as a run that mints its own
    // directory. Two pocket runs in one planner workspace can still touch the
    // same scratch files; serializing *that* would need occupancy derived from
    // in-flight pocket runs rather than sessions, which is a separate change.
    if (frozen.spec.kind === 'pocket') return null;
    if (frozen.spec.kind === 'review-loop') return treeRootOf(frozen.spec.run.worktreeCwd);
    // PA-171: a remote run's working tree is on another machine. Its target
    // serialises it there (`start_session` → `PromptQueueService`), so a key
    // here would only block a local tree the run never touches.
    if ((frozen.hostId ?? null) !== null) return null;
    if (hook.conversation_mode === 'per-issue') {
      // PA-26: the *agent-aware* lookup, so this stays consistent with what
      // `startRun` will actually do. A delivery whose label moved it to another
      // agent abandons that conversation, and with it that conversation's
      // worktree — keying it there would park the new run behind a tree it is
      // never going to enter.
      const mapped = this.issueConversationFor(hook, frozen.subjectKey, frozen.agent, null);
      if (mapped !== null && (mapped.cwd === frozen.cwd || isContained(frozen.cwd, mapped.cwd))) {
        return treeRootOf(mapped.cwd);
      }
    }
    return sharedTree;
  }

  /**
   * Whether a cached conversation belongs to `agent` — the single authority
   * `issueConversationFor` (decide whether to continue) and `remember` (decide
   * whether a run may update the row or must replace it) both read, so the two
   * cannot disagree about the same row.
   *
   * PA-26: a known agent must equal the delivery's. PA-30: a NULL agent — a row
   * written before the column existed — is decided by whoever actually last ran
   * the subject, recovered from the delivery history, because the row's
   * `agent_session_id` belongs to *that* agent and is not portable across
   * agents (an `agentSessionId` handed to another agent's CLI resumes nothing,
   * and fails asynchronously). NULL with no recoverable owner is "no match":
   * there is no reason to believe the cached id belongs to `agent`, and
   * resuming an unverifiable id is the wedge this feature exists to prevent.
   */
  private ownsConversation(cached: WebhookIssueSessionRow, agent: string, hostId: string | null): boolean {
    // PA-171: a conversation lives on one host. A session or chat id on mac01
    // means nothing on dev01, so a delivery routed elsewhere starts fresh —
    // PA-26's agent rule, applied to the machine. NULL is this server, which
    // is what every row written before the column existed is.
    if ((cached.host_id ?? null) !== hostId) return false;
    if (cached.agent !== null) return cached.agent === agent;
    const owner = readLastRunAgentForIssue(this.db, cached.webhook_id, cached.issue_key);
    return owner !== null && owner === agent;
  }

  /**
   * The conversation cached for this subject, or null if there is none to
   * continue.
   *
   * PA-26 (reporter: "if agent not same, it should create new session with new
   * agent instead of deliver to existing chat session"): a `per-issue`
   * conversation belongs to the agent that has been having it. A Jira
   * `agent:<id>` label can change which agent a delivery runs — that is the
   * whole point of `autoSelectAgentModel`, and the reported reason for using it
   * is the previous agent running out of quota — so continuing the old
   * conversation would honour the label for the spec and then ignore it for the
   * transcript. Worse, `resume` hands one agent's `agentSessionId` to another
   * agent's CLI, which is not a portable identifier at all.
   *
   * Deliberately compares the *agent* only. A `model:` label naming a different
   * model of the same agent is a mid-conversation model switch, which sessions
   * already support (PA-17 emits `model_changed`), and starting a fresh chat for
   * it would throw away history nobody asked to lose.
   *
   * Pure: the abandonment is logged once by `startRun`, which is where the
   * decision is acted on, rather than here, which two callers reach.
   */
  /**
   * PA-199 (Round 7 revised C1 / C2): if `frozen` is a local coding
   * `per-issue` delivery whose issue conversation belongs to a session
   * currently resuming (boot gate or spawn window), return that resuming
   * session and its reserved working tree root.
   */
  private resumingPerIssueTarget(
    hook: WebhookRow,
    frozen: FrozenRun,
  ): { sessionId: string; cwd: string; treeRoot: string } | null {
    if (frozen.spec.kind === 'pocket') return null;
    if (frozen.spec.kind === 'review-loop') {
      const workerId = frozen.spec.run.existingWorkerSessionId;
      const workerConvId = frozen.spec.run.existingWorkerAgentSessionId;
      return (
        (workerId ? this.resumingSessionFor(workerId) : null) ??
        (workerConvId ? this.resumingSessionFor(workerConvId) : null)
      );
    }
    if ((frozen.hostId ?? null) !== null) return null;
    if (hook.conversation_mode !== 'per-issue') return null;
    const mapped = this.issueConversationFor(hook, frozen.subjectKey, frozen.agent, null);
    if (mapped === null) return null;
    const sameProject = mapped.cwd === frozen.cwd || isContained(frozen.cwd, mapped.cwd);
    if (!sameProject) return null;
    const resuming =
      (mapped.session_id ? this.resumingSessionFor(mapped.session_id) : null) ??
      (mapped.agent_session_id ? this.resumingSessionFor(mapped.agent_session_id) : null);
    return resuming;
  }

  private issueConversationFor(
    hook: WebhookRow,
    subjectKey: string,
    agent: string,
    hostId: string | null,
  ): WebhookIssueSessionRow | null {
    if (hook.conversation_mode !== 'per-issue') return null;
    const mapped = readWebhookIssueSession(this.db, hook.id, subjectKey);
    if (mapped === null) return null;
    return this.ownsConversation(mapped, agent, hostId) ? mapped : null;
  }

  /**
   * Park a delivery behind whatever holds its working tree.
   *
   * Answers **2xx**, always. Jira Data Center does not retry and a 4xx only
   * makes it retry harder, so "accepted, and it will run shortly" is the honest
   * answer — the work is persisted and nothing has been lost. A full queue is
   * recorded as `throttled`, matching what a concurrency cap already does.
   */
  private parkDelivery(
    hook: WebhookRow,
    deliveryId: string,
    queueKey: string,
    frozen: FrozenRun,
    position: number,
    reasonText?: string,
  ): DeliveryOutcome {
    // PA-27 ("if new update re-queue agent A, it created a 'copy' of agent A
    // instead of 'move' agent A to queue directory"): a `per-issue`
    // conversation is one waiter, not one per delivery. Without this check, a
    // second update to an issue that is *already* queued behind this tree adds
    // a second, independent `webhook_deliveries` row and a second `RunQueue`
    // item for the same subject — `queuedByTree` then renders two lines for
    // the same issue, which is the "copy" the report describes. The existing
    // waiter is refreshed with the newest payload's rendered run instead, so
    // what eventually executes reflects the latest Jira content, and the new
    // delivery is closed out rather than given a queue slot of its own. Scoped
    // to `per-issue`: that is the only mode with a stable subject identity to
    // merge on — every other delivery is independent work by design.
    if (hook.conversation_mode === 'per-issue' && frozen.spec.kind !== 'push-session') {
      const existing = readQueuedWebhookDeliveries(this.db, hook.id).find(
        (d) => d.issue_key === frozen.subjectKey && d.id !== deliveryId,
      );
      if (existing !== undefined) {
        updateWebhookDelivery(this.db, existing.id, {
          rendered_prompt: frozen.prompt,
          queued_spec_json: JSON.stringify(frozen),
        });
        const reason = `Merged into the delivery already queued for ${frozen.subjectKey}.`;
        this.closeDelivery(hook, deliveryId, 'skipped', reason);
        return accepted('skipped', deliveryId, reason);
      }
    }
    const queuedAt = this.now();
    // Persisted before the enqueue so the row is never `queued` with no spec to
    // run, which is the one state `pending()` cannot recover from.
    updateWebhookDelivery(this.db, deliveryId, {
      status: 'queued',
      queue_key: queueKey,
      queued_at: queuedAt,
      queued_spec_json: JSON.stringify(frozen),
      reason: reasonText ?? `Waiting for another agent to finish in ${queueKey}.`,
    });
    const enqueued = this.queue.enqueue(
      {
        id: deliveryId,
        key: queueKey,
        enqueuedAt: queuedAt,
        run: () => this.runQueued(deliveryId, queueKey),
      },
      this.queueStore,
    );
    if (!enqueued) {
      const reason = 'The queue for this directory is full.';
      this.closeDelivery(hook, deliveryId, 'throttled', reason);
      updateWebhookDelivery(this.db, deliveryId, { queued_at: null, queued_spec_json: null });
      return accepted('throttled', deliveryId, reason);
    }
    const actualPosition = this.queue.positionOf(deliveryId) ?? position;
    updateWebhook(this.db, hook.id, {
      last_delivery_at: queuedAt,
      last_delivery_status: 'queued',
      last_error: null,
    });
    return {
      status: 'queued',
      httpStatus: 202,
      deliveryId,
      sessionId: null,
      reason: `Queued at position ${actualPosition}, waiting for ${queueKey}.`,
      duplicate: false,
    };
  }

  /**
   * Run a delivery the queue has just granted its working tree.
   *
   * Never throws: the queue has nobody to report an exception to, and a run
   * that dies here must still release the tree it was handed.
   */
  private async runQueued(deliveryId: string, key: string): Promise<void> {
    // `key` is passed in rather than re-read from the row, because the row may
    // be gone: `DELETE /api/webhooks/:id/deliveries` can remove a waiter, and a
    // grant with nothing left to hand it back would block that tree — for every
    // later delivery *and* every human prompt — until the server restarted.
    const release = (): void => {
      this.queue.release(key, deliveryId);
      this.heldKeys.delete(deliveryId);
    };

    const row = readWebhookDelivery(this.db, deliveryId);
    if (row === null || row.status !== 'queued') {
      release();
      return;
    }
    this.heldKeys.set(deliveryId, key);

    const hook = row.webhook_id !== null ? readWebhook(this.db, row.webhook_id) : null;
    // A webhook deleted or switched off while this waited. The delivery is
    // history now, not work: running it would apply a configuration nobody has
    // any more, and `webhook_issue_sessions` has already CASCADEd away.
    if (hook === null || hook.enabled !== 1) {
      this.settleDelivery(
        deliveryId,
        row.webhook_id,
        'failed',
        hook === null
          ? 'The webhook was deleted while this delivery was queued.'
          : 'The webhook was switched off while this delivery was queued.',
        row.received_at,
      );
      release();
      return;
    }

    let frozen: FrozenRun;
    try {
      frozen = JSON.parse(row.queued_spec_json ?? '') as FrozenRun;
    } catch {
      this.settleDelivery(
        deliveryId,
        row.webhook_id,
        'failed',
        'This delivery was queued but its saved run could not be read.',
        row.received_at,
      );
      release();
      return;
    }

    // PA-199 (Round 7 revised C1 / C2): if this delivery's per-issue target
    // session is STILL resuming (e.g. stale key), keep it as a queued webhook
    // delivery keyed on the resuming tree root.
    const resumingTarget = this.resumingPerIssueTarget(hook, frozen);
    if (resumingTarget !== null) {
      const targetKey = resumingTarget.treeRoot;
      if (targetKey !== key) {
        updateWebhookDelivery(this.db, deliveryId, { queue_key: targetKey });
      }
      release();
      this.queue.requeue(
        {
          id: deliveryId,
          key: targetKey,
          enqueuedAt: row.queued_at ?? row.received_at,
          run: () => this.runQueued(deliveryId, targetKey),
        },
        this.queueStore,
      );
      return;
    }

    // PA-301: If this queued push-session delivery's target session is STILL
    // inside PA-199's boot-resume gate, keep waiting on its tree root.
    if (frozen.spec.kind === 'push-session') {
      const target = frozen.spec.run;
      const resuming =
        this.resumingSessionFor(target.targetSessionId) ??
        (target.targetAgentSessionId
          ? this.resumingSessionFor(target.targetAgentSessionId)
          : null);
      if (resuming !== null) {
        const targetKey = resuming.treeRoot;
        if (targetKey !== key) {
          updateWebhookDelivery(this.db, deliveryId, { queue_key: targetKey });
        }
        release();
        this.queue.requeue(
          {
            id: deliveryId,
            key: targetKey,
            enqueuedAt: row.queued_at ?? row.received_at,
            run: () => this.runQueued(deliveryId, targetKey),
          },
          this.queueStore,
        );
        return;
      }
    }

    updateWebhookDelivery(this.db, deliveryId, {
      status: 'starting',
      reason: frozen.autoRoutedReason ?? null,
    });
    const started = await this.startRun(hook, deliveryId, frozen, true);
    // PA-301: a queue-wake push-session fallback that re-parked onto the
    // fallback tree has already released the old push tree and claimed its new
    // queued slot; do not release anything here.
    if (started.requeued === true) return;
    // `startRun` failing means no session was ever created, so nothing will
    // ever settle it — the tree has to come back now or the queue stalls on a
    // holder that does not exist.
    if (started.sessionId === null) {
      this.releaseTree(deliveryId);
      this.queue.release(key, deliveryId);
    }
  }

  /**
   * Start (or continue) the run for one delivery.
   *
   * `per-issue` has three cases, and the middle one is the reason the mapping
   * row stores a cwd: the worktree belongs to the *issue*, so a resumed
   * conversation must run in the tree the first delivery made rather than mint a
   * second one per event.
   */
  private async startRun(
    hook: WebhookRow,
    deliveryId: string,
    frozen: FrozenRun,
    fromQueue = false,
  ): Promise<{
    started: boolean;
    sessionId: string | null;
    plannerChatId?: string;
    error: string | null;
    /** PA-171: a remote dispatch a cap refused, closed as `throttled`. */
    throttled?: boolean;
    /** PA-301: true when a queue-wake fallback re-parked onto its fallback tree. */
    requeued?: boolean;
  }> {
    const { subjectKey, prompt, cwd } = frozen;
    const hostId = frozen.hostId ?? null;
    const startedAt = this.now();
    updateWebhookDelivery(this.db, deliveryId, { started_at: startedAt });

    // PA-301: Push-session routed delivery (direct or woken from RunQueue).
    if (frozen.spec.kind === 'push-session') {
      return this.startPushSessionRun(hook, deliveryId, frozen, startedAt, fromQueue);
    }

    // PA-26: the sink stamps the conversation cache with the agent that is
    // actually running, which is what makes the mismatch below detectable at
    // all — `frozen.agent`, never `hook.agent`, or a label-overridden delivery
    // would cache the configured agent it did not use.
    const sink = this.sinkFor(hook, deliveryId, subjectKey, startedAt, cwd, frozen.agent, null);

    // The saved agent may have been a coding agent that a Jira label moved to a
    // Pocket Agent (or the reverse), so the row's own `agent` is corrected to
    // what actually ran rather than left describing something that did not.
    // Read off the frozen run, not re-resolved: a queued delivery must run the
    // agent it was accepted as, not whatever the labels would say now.
    this.recordEffectiveAgent(deliveryId, frozen.agent);

    // PA-26: say so, exactly once, when this subject's cached conversation is
    // not this delivery's to continue. "Why did it start a new chat instead of
    // continuing the old one" is the support question this behaviour generates,
    // and this line is the answer — the same reasoning the filter's
    // human-readable non-match reasons are recorded for. PA-30: a NULL-agent
    // row that `ownsConversation` declines (its owner was someone else, or is
    // unrecoverable) restarts just the same, and the log names the recovered
    // owner when there was one.
    if (hook.conversation_mode === 'per-issue') {
      const cached = readWebhookIssueSession(this.db, hook.id, subjectKey);
      if (cached !== null && !this.ownsConversation(cached, frozen.agent, hostId)) {
        const hostChanged = (cached.host_id ?? null) !== hostId;
        const from =
          cached.agent ??
          readLastRunAgentForIssue(this.db, hook.id, subjectKey) ??
          'unknown-agent';
        this.opts.logger?.info(
          {
            webhook: hook.id,
            delivery: deliveryId,
            subject: subjectKey,
            from,
            to: frozen.agent,
            ...(hostChanged ? { fromHost: cached.host_id ?? 'local', toHost: hostId ?? 'local' } : {}),
          },
          hostChanged
            ? 'webhook per-issue conversation restarted because the host changed'
            : 'webhook per-issue conversation restarted because the agent changed',
        );
        // PA-171: dropped now rather than by the run's first `remember`, so a
        // remote dispatch that fails before it has a ref cannot leave the old
        // host's ids for the next delivery to try.
        if (hostChanged) deleteWebhookIssueSession(this.db, hook.id, subjectKey);
      }
    }

    // PA-171: a run on another host. Everything above this line — the row's
    // effective agent, the per-issue restart decision — is identical; what
    // follows is the remote composite instead of worktree → session → prompt.
    if (hostId !== null) return this.startRemoteRun(hook, deliveryId, frozen, hostId, startedAt);

    // PA-198 / PA-200: orchestration runs.
    if (frozen.spec.kind === 'review-loop') {
      return this.startReviewLoopRun(hook, deliveryId, frozen, startedAt);
    }
    if (frozen.spec.kind === 'epic-orchestration') {
      return this.startEpicOrchestrationRun(hook, deliveryId, frozen, startedAt);
    }

    // PA-10: a Pocket Agent run. Checked before everything below because none
    // of it applies — the three `per-issue` session cases are about resuming a
    // *session*, and a pocket conversation is a chat that `startPocketAgent`
    // resumes itself from the mapping row.
    const effectivePrompt = frozen.ciLogFetch
      ? await this.attachCiLogsToPrompt(deliveryId, prompt, frozen.ciLogFetch)
      : prompt;

    if (frozen.spec.kind === 'pocket') {
      const pocketSpec = frozen.spec.run;
      // PA-26: a chat belongs to the Pocket Agent that has been having it, and
      // a `pocket:<id>` label can name a *different* one — whose tools, model
      // and workspace are genuinely another agent's. Resuming across that
      // would be the same bug as resuming across two coding agents.
      const mapped = this.issueConversationFor(hook, subjectKey, frozen.agent, null);
      const outcome = await this.executor.startPocketAgent(
        deliveryId,
        {
          ...pocketSpec,
          prompt: effectivePrompt,
          ...(mapped?.planner_chat_id ? { resumeChatId: mapped.planner_chat_id } : {}),
          turnOrigin: { origin: 'webhook', webhookDeliveryId: deliveryId },
        },
        sink,
      );
      // `sessionId` stays null for a pocket run — there is no session. The
      // delivery's link is `planner_chat_id`, set through `sink.onPlannerChat`.
      return outcome.ok
        ? { started: true, sessionId: null, plannerChatId: outcome.chatId, error: null }
        : { started: false, sessionId: null, error: outcome.error };
    }

    const codingSpec = frozen.spec.run;

    if (hook.conversation_mode === 'per-issue') {
      const mapped = this.issueConversationFor(hook, subjectKey, frozen.agent, null);
      const sameProject = mapped !== null && (mapped.cwd === cwd || isContained(cwd, mapped.cwd));

      // Case 1: the conversation is still live in the same project directory
      // (and NOT resuming — gated before `startRun` by `resumingPerIssueTarget`).
      // Nothing to create, nothing to resume — direct follow-up turn in the
      // session already handling this issue, preserving `directoryPolicy: 'allow'`
      // and the `skip-queue` label identically to master (Round 7 revised C1).
      if (sameProject && mapped.session_id !== null && this.executor.isAlive(mapped.session_id)) {
        const live = this.opts.sessions.get(mapped.session_id);
        if (live !== undefined && live.transport === 'structured') {
          const ok = this.executor.followUp(
            deliveryId,
            live as StructuredLikeSession,
            effectivePrompt,
            sink,
            { origin: 'webhook', webhookDeliveryId: deliveryId },
          );
          return { started: ok, sessionId: ok ? mapped.session_id : null, error: null };
        }
      }
      // Case 2: the conversation exists in the same project directory but its
      // session has ended. Resume it in the worktree the first delivery made,
      // rather than minting a second one. If the project mapping changed to a
      // different directory, start fresh in the new cwd.
      if (sameProject && mapped.agent_session_id !== null) {
        const outcome = await this.executor.start(
          deliveryId,
          {
            ...codingSpec,
            reuseCwd: mapped.cwd,
            resume: { agentSessionId: mapped.agent_session_id },
            prompt: effectivePrompt,
            turnOrigin: { origin: 'webhook', webhookDeliveryId: deliveryId },
          },
          sink,
        );
        return outcome.ok
          ? { started: true, sessionId: outcome.sessionId, error: null }
          : { started: false, sessionId: null, error: outcome.error };
      }
    }

    const outcome = await this.executor.start(
      deliveryId,
      {
        ...codingSpec,
        prompt: effectivePrompt,
        turnOrigin: { origin: 'webhook', webhookDeliveryId: deliveryId },
      },
      sink,
    );
    return outcome.ok
      ? { started: true, sessionId: outcome.sessionId, error: null }
      : { started: false, sessionId: null, error: outcome.error };
  }

  /**
   * PA-301: Attempt hybrid push-session routing for an inbound `forgejo-actions`
   * or `bamboo` delivery when `pushSessionRouting.enabled` is true.
   *
   * Returns `{ handled: true, outcome }` when routed (or parked on `RunQueue`
   * for `whenBusy === 'queue'`), or `{ handled: false, ciLogFetch }` when
   * ineligible (after recording `push_watch_id` and `push_routing_fallback_reason`
   * on the delivery row so the normal fallback path proceeds cleanly).
   */
  private async tryDispatchPushSessionRouting(params: {
    hook: WebhookRow;
    type: 'forgejo-actions' | 'bamboo';
    deliveryId: string;
    facts: ForgejoActionsEventFacts | BambooEventFacts;
    subjectKey: string;
    route: { cwd: string; autoRoutedReason: string | null; hostId: string | null };
    prompt: { text: string; truncated: boolean };
    pushRouting: CiPushSessionRoutingConfig;
    fallback:
      | {
          kind: 'coding';
          run: Omit<RunSpec, 'prompt'>;
          cwd: string;
          agent: string;
          sharedTree: string | null;
          sharedBranchName: string | null;
        }
      | {
          kind: 'pocket';
          run: Omit<PocketRunSpec, 'prompt'>;
          cwd: string;
          agent: string;
          sharedTree: null;
          sharedBranchName: null;
        };
    directoryPolicy: { policy: WebhookDirectoryPolicy; skippedByLabel: boolean };
  }): Promise<
    | { handled: true; outcome: DeliveryOutcome }
    | { handled: false; ciLogFetch: FrozenCiLogFetchSpec | null }
  > {
    const {
      hook,
      type,
      deliveryId,
      facts,
      subjectKey,
      route,
      prompt,
      pushRouting,
      fallback,
      directoryPolicy,
    } = params;

    const buildState = facts.buildState;
    if (buildState !== 'Failed' && buildState !== 'Recovered' && buildState !== 'Successful') {
      return { handled: false, ciLogFetch: null };
    }

    const fj = type === 'forgejo-actions' ? (facts as ForgejoActionsEventFacts) : null;
    const bamboo = type === 'bamboo' ? (facts as BambooEventFacts) : null;

    const buildLabel = fj
      ? fj.sha
        ? `commit ${fj.sha.slice(0, 8)}`
        : fj.subjectKey
      : bamboo?.buildResultKey
        ? `build ${bamboo.buildResultKey}`
        : (bamboo?.planKey ?? subjectKey);

    const expectedBranch = fj ? fj.branch : (bamboo?.branch ?? null);

    const buildCiLogFetch = (watchId: string | null): FrozenCiLogFetchSpec | null => {
      if (buildState !== 'Failed' || !pushRouting.attachFailureLogs || route.hostId !== null) {
        return null;
      }
      if (fj) {
        const buildKey = fj.workflow
          ? `${fj.repoFullName}:${fj.workflow}${fj.runNumber !== null ? ` #${fj.runNumber}` : ''}`
          : `${fj.repoFullName}${fj.runNumber !== null ? ` #${fj.runNumber}` : ''}`;
        return {
          kind: 'forgejo',
          watchId,
          repoFullName: fj.repoFullName,
          runId: fj.runId,
          buildNumber: fj.runNumber,
          sha: fj.sha,
          repositoryUrl: fj.repositoryUrl,
          buildKey,
        };
      }
      if (bamboo?.buildResultKey) {
        return {
          kind: 'bamboo',
          watchId,
          buildResultKey: bamboo.buildResultKey,
          buildKey: bamboo.buildResultKey,
        };
      }
      return null;
    };

    let watch: AgentBuildWatch | null = null;
    let priorFailureTarget: PriorPushRoutedTarget | null = null;

    if (buildState === 'Failed') {
      if (fj && fj.sha && this.ciPushRouting) {
        watch = this.ciPushRouting.findForgejoWatchBySha(fj.sha, {
          repoFullName: fj.repoFullName,
          repoPath: route.cwd,
        });
      } else if (bamboo && this.ciPushRouting) {
        watch = this.ciPushRouting.findBambooWatchByBuildKey(bamboo.buildResultKey ?? '', {
          sha: bamboo.sha ?? null,
          repoPath: route.cwd,
        });
        if (watch === null && bamboo.buildResultKey) {
          const nudged = await this.ciPushRouting.nudgeBambooBuild(bamboo.buildResultKey, {
            repoPath: route.cwd,
          });
          watch = nudged.watch;
        }
      }
    } else {
      // Recovered / Successful follow-up: only route if the most recent CI state
      // delivery for this subject was a push-routed failure.
      const priorFailure = readLastPushRoutedFailureForSubject(
        this.db,
        hook.id,
        subjectKey,
        deliveryId,
      );
      if (priorFailure === null) {
        return { handled: false, ciLogFetch: null };
      }
      watch =
        priorFailure.push_watch_id && this.ciPushRouting
          ? this.ciPushRouting.getWatchById(priorFailure.push_watch_id)
          : null;
      priorFailureTarget = {
        sessionId: priorFailure.session_id,
        agentSessionId: priorFailure.agent_session_id,
        watchId: priorFailure.push_watch_id ?? null,
        pushedAt: watch?.pushedAt ?? null,
        cwd: priorFailure.cwd,
        branch: watch?.branch ?? null,
      };
    }

    const decision = await evaluatePushSessionRouting({
      config: pushRouting,
      webhookId: hook.id,
      webhookSkipPermissions: hook.skip_permissions === 1,
      subjectKey,
      deliveryId,
      routeHostId: route.hostId,
      buildState,
      buildLabel,
      expectedBranch,
      watch,
      priorFailureTarget,
      now: this.now(),
      deps: {
        db: this.db,
        sessions: this.opts.sessions,
        agents: this.opts.agents,
        workspaces: this.opts.workspaces,
        resumingSessionFor: (idOrConv) => this.resumingSessionFor(idOrConv),
        ...(this.opts.resolveGitBranch ? { resolveBranch: this.opts.resolveGitBranch } : {}),
      },
    });

    const ciLogFetch = buildCiLogFetch(decision.watchId);

    if (!decision.eligible) {
      updateWebhookDelivery(this.db, deliveryId, {
        routed_to_pushing_session: 0,
        push_watch_id: decision.watchId,
        push_routing_fallback_reason: decision.reason,
      });
      return { handled: false, ciLogFetch };
    }

    const routedHeader =
      buildState === 'Failed'
        ? `Auto-routed CI failure: the commit pushed by this session failed CI (${buildLabel}).`
        : `Auto-routed CI ${buildState.toLowerCase()}: CI for the commit pushed by this session is now green (${buildLabel}).`;
    const routedPrompt = `${routedHeader}\n\n${prompt.text}`;
    const title = titleOf(hook.name, type, facts);

    const pushFrozen: FrozenRun = {
      subjectKey,
      prompt: routedPrompt,
      cwd: decision.cwd,
      agent: decision.agent,
      spec: {
        kind: 'push-session',
        run: {
          watchId: decision.watchId,
          pushedAt: decision.pushedAt,
          targetSessionId: decision.sessionId,
          targetAgentSessionId: decision.agentSessionId,
          targetAgent: decision.agent,
          targetCwd: decision.cwd,
          targetSkipPermissions: decision.skipPermissionsEnabled,
          expectedBranch: expectedBranch ?? watch?.branch ?? null,
          buildState,
          buildLabel,
          title,
          fallback,
          fallbackPrompt: prompt.text,
          fallbackDirectoryPolicy: directoryPolicy.policy,
          fallbackSkippedByLabel: directoryPolicy.skippedByLabel,
        },
      },
      directoryPolicy: 'queue',
      skippedByLabel: false,
      autoRoutedReason: route.autoRoutedReason,
      hostId: null,
      sharedBranchName: null,
      ...(ciLogFetch !== null ? { ciLogFetch } : {}),
    };

    updateWebhookDelivery(this.db, deliveryId, {
      rendered_prompt: routedPrompt,
      payload_truncated: prompt.truncated ? 1 : 0,
      queue_skipped_by_label: directoryPolicy.skippedByLabel ? 1 : 0,
      routed_to_pushing_session: 1,
      push_watch_id: decision.watchId,
      push_routing_fallback_reason: null,
      agent: decision.agent,
      cwd: decision.cwd,
      skip_permissions_enabled: decision.skipPermissionsEnabled ? 1 : 0,
      ...(route.autoRoutedReason !== null ? { reason: route.autoRoutedReason } : {}),
    });

    // Busy or boot-resuming pushing session (only reachable when `whenBusy === 'queue'`).
    if (decision.busy || decision.targetKind === 'resuming') {
      return {
        handled: true,
        outcome: this.parkDelivery(
          hook,
          deliveryId,
          decision.treeRoot,
          pushFrozen,
          this.queue.depth(decision.treeRoot) + 1,
          `Waiting for pushing session ${decision.sessionId} in ${decision.treeRoot}.`,
        ),
      };
    }

    const acquired = this.queue.tryAcquire(decision.treeRoot, deliveryId);
    if (!acquired.granted) {
      if (buildState === 'Failed' && pushRouting.whenBusy === 'queue') {
        return {
          handled: true,
          outcome: this.parkDelivery(
            hook,
            deliveryId,
            decision.treeRoot,
            pushFrozen,
            acquired.position,
            `Waiting for pushing session ${decision.sessionId} in ${decision.treeRoot}.`,
          ),
        };
      }
      const busyReason =
        buildState === 'Failed'
          ? 'Pushing session working tree is busy (whenBusy=fallback)'
          : 'Pushing session working tree is busy; skipping recovery routing';
      updateWebhookDelivery(this.db, deliveryId, {
        routed_to_pushing_session: 0,
        push_routing_fallback_reason: busyReason,
        agent: fallback.agent,
        cwd: fallback.cwd,
        skip_permissions_enabled: hook.skip_permissions,
      });
      return { handled: false, ciLogFetch };
    }

    this.heldKeys.set(deliveryId, decision.treeRoot);
    const started = await this.startRun(hook, deliveryId, pushFrozen, false);
    return {
      handled: true,
      outcome: {
        status: started.started ? 'running' : started.throttled === true ? 'throttled' : 'failed',
        httpStatus: 202,
        deliveryId,
        sessionId: started.sessionId,
        ...(started.plannerChatId !== undefined ? { plannerChatId: started.plannerChatId } : {}),
        reason: started.error ?? route.autoRoutedReason,
        duplicate: false,
      },
    };
  }

  /**
   * PA-301: Execute a push-session routed delivery (either directly or after
   * waiting on `RunQueue`). Re-validates guardrails when waking from the queue
   * so any branch switch, deleted worktree, or newer human prompt that occurred
   * while parked cleanly falls back to the normal webhook run.
   */
  private async startPushSessionRun(
    hook: WebhookRow,
    deliveryId: string,
    frozen: FrozenRun,
    startedAt: number,
    fromQueue: boolean,
  ): Promise<{
    started: boolean;
    sessionId: string | null;
    plannerChatId?: string;
    error: string | null;
    throttled?: boolean;
    requeued?: boolean;
  }> {
    if (frozen.spec.kind !== 'push-session') {
      return { started: false, sessionId: null, error: 'Invalid push-session run spec.' };
    }
    const run = frozen.spec.run;

    const fallbackToNormal = async (fallbackReason: string) => {
      // Release the pushing session's tree before evaluating the fallback's
      // own tree gates so we neither hold an unrelated worktree grant nor
      // bypass serialization on the fallback directory.
      this.releaseTree(deliveryId);

      const fallbackDirectoryPolicy =
        run.fallbackDirectoryPolicy ?? (hook.directory_policy as WebhookDirectoryPolicy);
      const fallbackSkippedByLabel = run.fallbackSkippedByLabel ?? false;

      updateWebhookDelivery(this.db, deliveryId, {
        routed_to_pushing_session: 0,
        push_routing_fallback_reason: fallbackReason,
        agent: run.fallback.agent,
        cwd: run.fallback.cwd,
        skip_permissions_enabled: hook.skip_permissions,
        queue_skipped_by_label: fallbackSkippedByLabel ? 1 : 0,
        rendered_prompt: run.fallbackPrompt,
      });
      const fallbackFrozen: FrozenRun = {
        subjectKey: frozen.subjectKey,
        prompt: run.fallbackPrompt,
        cwd: run.fallback.cwd,
        agent: run.fallback.agent,
        spec:
          run.fallback.kind === 'coding'
            ? { kind: 'coding', run: run.fallback.run }
            : { kind: 'pocket', run: run.fallback.run },
        directoryPolicy: fallbackDirectoryPolicy,
        skippedByLabel: fallbackSkippedByLabel,
        autoRoutedReason: frozen.autoRoutedReason ?? null,
        hostId: null,
        sharedBranchName: run.fallback.sharedBranchName ?? null,
        ...(frozen.ciLogFetch ? { ciLogFetch: frozen.ciLogFetch } : {}),
      };

      // Route the fallback through the exact same normal gates as `deliver()`:
      // 1. PA-199 boot-resume gate for `per-issue` targets.
      const resumingTarget = this.resumingPerIssueTarget(hook, fallbackFrozen);
      if (resumingTarget !== null) {
        this.parkDelivery(
          hook,
          deliveryId,
          resumingTarget.treeRoot,
          fallbackFrozen,
          this.queue.depth(resumingTarget.treeRoot) + 1,
          `Waiting for resuming session ${resumingTarget.sessionId} in ${resumingTarget.treeRoot}.`,
        );
        return { started: false, sessionId: null, error: null, requeued: true };
      }

      // 2. Working-tree serialization gate (`queueKeyFor` + `tryAcquire`)
      //    honouring the webhook's original `directoryPolicy`.
      const fallbackSharedTree =
        run.fallback.kind === 'coding'
          ? (run.fallback.sharedTree ??
            (run.fallback.run.worktree.mode === 'none' ? treeRootOf(run.fallback.cwd) : null))
          : null;
      const fallbackQueueKey = this.queueKeyFor(hook, fallbackFrozen, fallbackSharedTree);
      if (fallbackQueueKey !== null && fallbackFrozen.directoryPolicy === 'queue') {
        const acquired = this.queue.tryAcquire(fallbackQueueKey, deliveryId);
        if (!acquired.granted) {
          this.parkDelivery(hook, deliveryId, fallbackQueueKey, fallbackFrozen, acquired.position);
          return { started: false, sessionId: null, error: null, requeued: true };
        }
        this.heldKeys.set(deliveryId, fallbackQueueKey);
      }

      return this.startRun(hook, deliveryId, fallbackFrozen, false);
    };

    let targetSessionId = run.targetSessionId;
    let targetAgentSessionId = run.targetAgentSessionId;
    let targetAgent = run.targetAgent;
    let targetCwd = run.targetCwd;
    let targetSkipPermissions = run.targetSkipPermissions;

    if (fromQueue) {
      const currentConfig = parsePushSessionRoutingConfig(hook.push_session_routing_json);
      if (!currentConfig?.enabled) {
        return fallbackToNormal('Push-session routing was disabled while this delivery was queued');
      }
      const watch =
        run.watchId && this.ciPushRouting ? this.ciPushRouting.getWatchById(run.watchId) : null;
      const recheck = await evaluatePushSessionRouting({
        config: {
          ...normalizePushSessionRoutingConfig(currentConfig),
          // Once granted the tree by RunQueue, the pushing session must be idle.
          whenBusy: 'fallback',
        },
        webhookId: hook.id,
        webhookSkipPermissions: hook.skip_permissions === 1,
        subjectKey: frozen.subjectKey,
        deliveryId,
        routeHostId: null,
        buildState: run.buildState,
        buildLabel: run.buildLabel,
        expectedBranch: run.expectedBranch,
        watch,
        priorFailureTarget:
          run.buildState === 'Failed'
            ? null
            : {
                sessionId: run.targetSessionId,
                agentSessionId: run.targetAgentSessionId,
                watchId: run.watchId,
                pushedAt: run.pushedAt,
                cwd: run.targetCwd,
                branch: run.expectedBranch,
              },
        now: this.now(),
        deps: {
          db: this.db,
          sessions: this.opts.sessions,
          agents: this.opts.agents,
          workspaces: this.opts.workspaces,
          resumingSessionFor: (idOrConv) => this.resumingSessionFor(idOrConv),
          ...(this.opts.resolveGitBranch ? { resolveBranch: this.opts.resolveGitBranch } : {}),
        },
      });
      if (!recheck.eligible) {
        return fallbackToNormal(recheck.reason);
      }
      targetSessionId = recheck.sessionId;
      targetAgentSessionId = recheck.agentSessionId;
      targetAgent = recheck.agent;
      targetCwd = recheck.cwd;
      targetSkipPermissions = recheck.skipPermissionsEnabled;
      updateWebhookDelivery(this.db, deliveryId, {
        agent: targetAgent,
        cwd: targetCwd,
        skip_permissions_enabled: targetSkipPermissions ? 1 : 0,
      });
    }

    const fullPrompt = frozen.ciLogFetch
      ? await this.attachCiLogsToPrompt(deliveryId, frozen.prompt, frozen.ciLogFetch)
      : frozen.prompt;

    this.recordEffectiveAgent(deliveryId, targetAgent);

    // Push-routed deliveries never overwrite `webhook_issue_sessions`; if a
    // finished pushing session is resumed, update `ci_watches.session_id`.
    const sink = this.localSink(hook, deliveryId, startedAt, (patch) => {
      if (patch.sessionId && run.watchId) {
        this.ciPushRouting?.updateWatchSessionId(run.watchId, patch.sessionId);
      }
    });

    const directLive = this.opts.sessions.get(targetSessionId);
    const live =
      directLive && directLive.isAlive() && directLive.transport === 'structured'
        ? directLive
        : targetAgentSessionId
          ? this.opts.sessions.findLiveConversationHolder(targetAgentSessionId)
          : null;

    if (live && live.isAlive() && live.transport === 'structured') {
      if (live.agentSessionId) {
        updateWebhookDelivery(this.db, deliveryId, { agent_session_id: live.agentSessionId });
      }
      const ok = this.executor.followUp(
        deliveryId,
        live as StructuredLikeSession,
        fullPrompt,
        sink,
        { origin: 'webhook', webhookDeliveryId: deliveryId },
      );
      return {
        started: ok,
        sessionId: ok ? live.id : null,
        error: ok
          ? null
          : 'The pushing coding session ended before the CI delivery could be sent.',
      };
    }

    if (targetAgentSessionId) {
      const outcome = await this.executor.start(
        deliveryId,
        {
          cwd: targetCwd,
          reuseCwd: targetCwd,
          worktree: { mode: 'none' },
          agent: targetAgent,
          title: run.title,
          prompt: fullPrompt,
          // Permission invariant: preserve the pushing session's own posture,
          // NEVER elevate to `hook.skip_permissions`.
          skipPermissions: targetSkipPermissions,
          resume: { agentSessionId: targetAgentSessionId },
          turnOrigin: { origin: 'webhook', webhookDeliveryId: deliveryId },
        },
        sink,
      );
      return outcome.ok
        ? { started: true, sessionId: outcome.sessionId, error: null }
        : { started: false, sessionId: null, error: outcome.error };
    }

    const err = 'The pushing coding session is no longer live or resumable.';
    this.settleDelivery(deliveryId, hook.id, 'failed', err, startedAt);
    return { started: false, sessionId: null, error: err };
  }

  /**
   * PA-301: Best-effort fetch & attach a sanitized, nonce-fenced CI failure log
   * tail right before delivering to the agent.
   *
   * Privacy invariant: NEVER persists raw CI log text or the fenced log block
   * in `webhook_deliveries.rendered_prompt` or logs — only a redacted metadata
   * placeholder (line count, byte count, truncated flag) is stored in SQLite.
   */
  private async attachCiLogsToPrompt(
    deliveryId: string,
    basePrompt: string,
    spec: FrozenCiLogFetchSpec,
  ): Promise<string> {
    if (!this.ciPushRouting) {
      const note =
        'Note: CI failure logs could not be pre-fetched automatically (CI build watch service is unavailable). Inspect the build directly via the CI API or build URL.';
      updateWebhookDelivery(this.db, deliveryId, {
        rendered_prompt: `${basePrompt}\n\n${note}`,
      });
      return `${basePrompt}\n\n${note}`;
    }

    const watch = spec.watchId ? this.ciPushRouting.getWatchById(spec.watchId) : null;
    const fetchParams: WebhookFailureLogFetchParams =
      spec.kind === 'forgejo'
        ? {
            kind: 'forgejo',
            watch,
            repoFullName: spec.repoFullName,
            runId: spec.runId,
            buildNumber: spec.buildNumber,
            sha: spec.sha,
            repositoryUrl: spec.repositoryUrl,
            buildKey: spec.buildKey,
          }
        : {
            kind: 'bamboo',
            watch,
            buildResultKey: spec.buildResultKey,
            buildKey: spec.buildKey,
          };

    const res = await this.ciPushRouting.fetchFailureLogsForWebhook(fetchParams);
    if (res.ok) {
      const placeholder = `[CI failure log tail attached at delivery time: ${res.attachment.lineCount} lines, ${res.attachment.byteCount} bytes${res.attachment.truncated ? ', truncated' : ''}]`;
      updateWebhookDelivery(this.db, deliveryId, {
        rendered_prompt: `${basePrompt}\n\n${placeholder}`,
      });
      return `${basePrompt}\n\n${res.attachment.block}`;
    }

    const note = `Note: CI failure logs could not be pre-fetched automatically (${res.reason}). Inspect the build directly via the CI API or build URL.`;
    updateWebhookDelivery(this.db, deliveryId, {
      rendered_prompt: `${basePrompt}\n\n${note}`,
    });
    return `${basePrompt}\n\n${note}`;
  }

  /**
   * PA-171: start one delivery on another host through the Hub, and watch it.
   *
   * The remote half of `startRun`, reporting into the same row. Three rules
   * carry it. **No local fallback**: a host that is down, a token the Hub
   * refuses, a folder the target rejects — each fails this delivery with the
   * reason, because "route XY to mac01" and "mac01 is down" are different
   * situations, exactly as an unmapped project is filtered rather than run in
   * the default `cwd`. **Approval is the target's**: nothing here carries a
   * skip decision across; whether the run may skip approvals there is that
   * host's own setting, and the row records what the target actually started
   * it with. **A cap refusal is `throttled`**, answered 2xx and retryable.
   */
  private async startRemoteRun(
    hook: WebhookRow,
    deliveryId: string,
    frozen: FrozenRun,
    hostId: string,
    startedAt: number,
  ): Promise<{ started: boolean; sessionId: string | null; error: string | null; throttled?: boolean }> {
    const routing = this.opts.webhookRouting;
    const remote = this.opts.remoteRuns;
    const fail = (error: string): { started: false; sessionId: null; error: string } => {
      this.settleDelivery(deliveryId, hook.id, 'failed', error, startedAt);
      return { started: false, sessionId: null, error };
    };
    // Recorded before anything else, so even a refusal below reads as "for
    // mac01". Skip-permissions is cleared: a remote run is not started with a
    // bypass from here, and only the target's answer can set it again.
    updateWebhookDelivery(this.db, deliveryId, {
      remote_host_id: hostId,
      skip_permissions_enabled: 0,
      cwd: frozen.cwd,
    });
    if (routing === undefined || remote === undefined || routing.credential() === null) {
      return fail(
        `Webhook routing is not set up on this server, so this delivery cannot run on ${hostId}. ` +
          'Turn webhook routing on for this host on the Hub page.',
      );
    }
    if (!routing.allows(hostId)) {
      return fail(
        `This server’s webhooks may not dispatch to ${hostId}. Add it to this host’s webhook routing on the Hub page.`,
      );
    }
    const label = routing.labelFor(hostId);
    const remember = this.issueRememberer(hook, frozen.subjectKey, startedAt, frozen.cwd, frozen.agent, hostId);
    const sink = this.remoteSink(deliveryId, hook, startedAt, hostId, remember);

    this.dispatching.add(deliveryId);
    try {
      let outcome: RemoteStartOutcome | null = null;
      // PA-26 on another host: the issue's conversation is already there, so
      // this is its next turn. The target resumes a finished session itself.
      const mapped = this.issueConversationFor(hook, frozen.subjectKey, frozen.agent, hostId);
      const ref =
        mapped === null
          ? null
          : frozen.spec.kind === 'pocket'
            ? mapped.planner_chat_id !== null
              ? `chat:${mapped.planner_chat_id}`
              : null
            : mapped.session_id !== null
              ? `session:${mapped.session_id}`
              : null;
      if (ref !== null) {
        outcome = await remote.start(deliveryId, { kind: 'follow-up', hostId, ref, prompt: frozen.prompt }, sink);
        if (!outcome.ok && outcome.gone) {
          // The cached conversation no longer exists there. Forget it and
          // start fresh, rather than failing every later delivery the same way.
          deleteWebhookIssueSession(this.db, hook.id, frozen.subjectKey);
          outcome = null;
        }
      }
      outcome ??= await remote.start(deliveryId, this.remoteSpecFor(hook, frozen, hostId), sink);
      if (outcome.ok) return { started: true, sessionId: null, error: null };
      const error = `${outcome.error}`;
      if (outcome.throttled) {
        this.closeDelivery(hook, deliveryId, 'throttled', error);
        updateWebhookDelivery(this.db, deliveryId, { error });
        return { started: false, sessionId: null, error, throttled: true };
      }
      this.opts.logger?.warn(
        { webhook: hook.id, delivery: deliveryId, host: hostId, hostLabel: label },
        'webhook delivery could not be dispatched to its remote host',
      );
      return fail(error);
    } finally {
      this.dispatching.delete(deliveryId);
    }
  }

  /**
   * The Hub dispatch for a frozen run. Every field is structured and decided
   * here: the title is the webhook's name and the validated subject key, a
   * component-shared Jira branch (`feature/<component>`, already sanitized by
   * `resolveComponentBranchName`) is passed as `branchName` so the target
   * creates or reuses that exact worktree, otherwise `branchBase` is minted
   * from the webhook name and subject key, and Jira text crosses inside the
   * already-fenced prompt.
   */
  private remoteSpecFor(hook: WebhookRow, frozen: FrozenRun, hostId: string): RemoteStartSpec {
    const title = `${hook.name} · ${frozen.subjectKey}`.slice(0, 200);
    if (
      frozen.spec.kind === 'pocket' ||
      frozen.spec.kind === 'review-loop' ||
      frozen.spec.kind === 'epic-orchestration'
    ) {
      return {
        kind: 'pocket',
        hostId,
        pocketAgentId:
          frozen.spec.kind === 'pocket'
            ? frozen.spec.run.plannerWorkspaceId
            : frozen.spec.run.orchestratorWorkspaceId,
        title,
        // A Pocket Agent model is a `planner_models` row id on *this* server,
        // meaningless on the target: the remote Pocket Agent's own default runs.
        modelId: null,
        prompt: frozen.prompt,
      };
    }
    if (frozen.spec.kind !== 'coding') {
      throw new Error(`Remote dispatch does not support spec kind "${frozen.spec.kind}".`);
    }
    const run = frozen.spec.run;
    const isNewBranch = run.worktree.mode === 'new-branch';
    const sharedBranchName = isNewBranch ? (frozen.sharedBranchName ?? null) : null;
    return {
      kind: 'coding',
      hostId,
      cwd: frozen.cwd,
      agent: frozen.agent,
      title,
      model: run.model ?? null,
      // `current-branch` is refused for a remote row at the route; a spec that
      // still carries it (saved before the row was made remote) runs in place.
      worktree: isNewBranch ? 'new-branch' : 'none',
      branchName: sharedBranchName,
      branchBase: sharedBranchName === null ? remoteBranchBase(hook.name, frozen.subjectKey) : null,
      prompt: frozen.prompt,
    };
  }

  /**
   * How a remote run reports into its delivery row. Built again from the row
   * alone when a restarted server (or the sweep) resumes waiting, which is why
   * it takes the webhook as nullable: a deleted webhook's open delivery still
   * settles.
   */
  private remoteSink(
    deliveryId: string,
    hook: WebhookRow | null,
    startedAt: number,
    hostId: string,
    remember: ReturnType<WebhookService['issueRememberer']> | null,
  ): RemoteRunSink {
    return {
      onRemoteRef: ({ ref, sessionId, chatId, cwd, state, skipPermissionsEnabled }) => {
        updateWebhookDelivery(this.db, deliveryId, {
          status: 'running',
          remote_host_id: hostId,
          remote_ref: ref,
          remote_state: state,
          session_id: sessionId,
          planner_chat_id: chatId,
          ...(cwd !== null ? { cwd } : {}),
          ...(skipPermissionsEnabled !== null ? { skip_permissions_enabled: skipPermissionsEnabled ? 1 : 0 } : {}),
        });
        if (hook !== null) {
          updateWebhook(this.db, hook.id, {
            last_delivery_at: startedAt,
            last_delivery_status: 'running',
            last_error: null,
          });
        }
        remember?.({
          ...(sessionId !== null ? { sessionId } : {}),
          ...(chatId !== null ? { plannerChatId: chatId } : {}),
          ...(cwd !== null ? { cwd } : {}),
        });
      },
      onRemoteState: (state) => {
        updateWebhookDelivery(this.db, deliveryId, { remote_state: state });
      },
      onSettled: (status, error) => {
        updateWebhookDelivery(this.db, deliveryId, { remote_state: null });
        this.settleDelivery(deliveryId, hook?.id ?? null, status, error, startedAt);
      },
    };
  }

  /**
   * PA-171: the remote half of the sweep. An open remote row with a ref and no
   * live wait loop is picked back up — that is both the 30 s backstop and how a
   * restarted server resumes waiting. One with no ref that is not mid-dispatch
   * never reached its target, and nothing will ever settle it otherwise.
   */
  private resumeRemoteRun(row: WebhookDeliveryRow): void {
    const hostId = row.remote_host_id;
    if (hostId === null || hostId === undefined) return;
    if (row.remote_ref === null || row.remote_ref === undefined) {
      if (this.dispatching.has(row.id)) return;
      this.settleDelivery(row.id, row.webhook_id, 'failed', row.error ?? `The dispatch to ${hostId} did not complete.`);
      return;
    }
    const remote = this.opts.remoteRuns;
    if (remote === undefined || remote.isWaiting(row.id)) return;
    const hook = row.webhook_id !== null ? readWebhook(this.db, row.webhook_id) : null;
    const remember =
      hook !== null && row.issue_key !== null
        ? this.issueRememberer(hook, row.issue_key, row.started_at ?? row.received_at, row.cwd ?? hook.cwd, row.agent, hostId)
        : null;
    remote.watch(row.id, hostId, row.remote_ref, this.remoteSink(row.id, hook, row.started_at ?? row.received_at, hostId, remember));
  }

  /**
   * Correct the delivery row's `agent` to what is actually about to run.
   *
   * `blankRow` copies the webhook's *configured* agent, because the row has to
   * exist (it is the idempotency claim) long before the filter has matched or
   * the prompt has rendered. With `autoSelectAgentModel` on, a Jira label can
   * then choose a different agent, and before PA-10 the row kept describing the
   * configured one — a latent wrong-history bug that becomes a visible one once
   * the override can cross between a coding agent and a Pocket Agent, since
   * `agentDisplayName` and the row's transcript link both key off it.
   *
   * A no-op when nothing was overridden, which is the overwhelmingly common case.
   */
  private recordEffectiveAgent(deliveryId: string, agent: string): void {
    const row = readWebhookDelivery(this.db, deliveryId);
    if (row === null || row.agent === agent) return;
    updateWebhookDelivery(this.db, deliveryId, { agent });
  }

  private sinkFor(
    hook: WebhookRow,
    deliveryId: string,
    issueKey: string,
    startedAt: number,
    resolvedCwd: string,
    /** PA-26: the agent actually running, stamped on the conversation cache. */
    agent: string,
    /** PA-171: the host it runs on; null = this server. */
    hostId: string | null,
  ): RunSink {
    const remember = this.issueRememberer(hook, issueKey, startedAt, resolvedCwd, agent, hostId);
    return this.localSink(hook, deliveryId, startedAt, remember);
  }

  /**
   * The per-issue cache writer one run uses — shared by the local sink and the
   * remote one (PA-171), so a remote conversation is remembered by the same
   * rules: a stale row is dropped, never patched.
   */
  private issueRememberer(
    hook: WebhookRow,
    issueKey: string,
    startedAt: number,
    resolvedCwd: string,
    agent: string,
    hostId: string | null,
  ): (patch: { sessionId?: string; agentSessionId?: string; plannerChatId?: string; cwd?: string }) => void {
    return (patch) => {
      if (hook.conversation_mode !== 'per-issue') return;
      const cached = readWebhookIssueSession(this.db, hook.id, issueKey);
      // PA-26: a row describing another agent's conversation is not this run's
      // history. `startRun` has already declined to continue it, so it is
      // dropped rather than updated — `upsertWebhookIssueSession` COALESCEs
      // `agent_session_id` and `planner_chat_id`, so an update would leave the
      // abandoned agent's ids in the row and the *next* delivery would resume
      // them. Discarding it costs nothing this feature has not already spent:
      // the row is a cache, and the conversation it names is being replaced.
      //
      // PA-30: the same holds when the row's agent is NULL. The row still
      // carries an `agent_session_id` that belongs to whoever ran before, and a
      // run that is not that owner must not preserve it — most importantly the
      // `onCwd` remember below fires *before* this run has produced an id of
      // its own, so the COALESCE would otherwise copy the abandoned id forward
      // under the new agent and poison the next resume. `ownsConversation` is
      // the same test `issueConversationFor` used to decline the row, so a run
      // that is genuinely continuing it (a same-owner resume) still updates in
      // place.
      const stale = cached !== null && !this.ownsConversation(cached, agent, hostId);
      if (stale) deleteWebhookIssueSession(this.db, hook.id, issueKey);
      const existing = stale ? null : cached;
      // `resolvedCwd`, not `hook.cwd`: the routed directory for *this*
      // delivery's project is the right fallback before `onCwd` has fired.
      const cwd = patch.cwd ?? existing?.cwd ?? resolvedCwd;
      upsertWebhookIssueSession(this.db, {
        webhook_id: hook.id,
        issue_key: issueKey,
        agent_session_id: patch.agentSessionId ?? existing?.agent_session_id ?? null,
        session_id: patch.sessionId ?? existing?.session_id ?? null,
        planner_chat_id: patch.plannerChatId ?? existing?.planner_chat_id ?? null,
        agent,
        cwd,
        host_id: hostId,
        created_at: existing?.created_at ?? startedAt,
        updated_at: startedAt,
      });
    };
  }

  private localSink(
    hook: WebhookRow,
    deliveryId: string,
    startedAt: number,
    remember: ReturnType<WebhookService['issueRememberer']>,
  ): RunSink {
    return {
      onCwd: (cwd) => {
        updateWebhookDelivery(this.db, deliveryId, { cwd });
        remember({ cwd });
      },
      onSessionStarted: (sessionId) => {
        // The session is real now, so `busyTreeRoots` can hold the tree and the
        // start-window grant must not: a grant outliving a session that dies
        // unnoticed would block the tree with nothing left to release it.
        const held = this.heldKeys.get(deliveryId);
        if (held !== undefined) this.queue.started(held, deliveryId);
        updateWebhookDelivery(this.db, deliveryId, { status: 'running', session_id: sessionId });
        updateWebhook(this.db, hook.id, {
          last_delivery_at: startedAt,
          last_delivery_status: 'running',
          last_error: null,
        });
        remember({ sessionId });
      },
      onAgentSessionId: (agentSessionId) => {
        updateWebhookDelivery(this.db, deliveryId, { agent_session_id: agentSessionId });
        remember({ agentSessionId });
      },
      /**
       * PA-10: the pocket counterpart of `onSessionStarted` — it stamps the
       * webhook the same way, because for a pocket run this *is* the moment the
       * run became real, and the row's `last_delivery_status` would otherwise
       * never leave `starting`.
       */
      onPlannerChat: (plannerChatId) => {
        updateWebhookDelivery(this.db, deliveryId, {
          status: 'running',
          planner_chat_id: plannerChatId,
        });
        updateWebhook(this.db, hook.id, {
          last_delivery_at: startedAt,
          last_delivery_status: 'running',
          last_error: null,
        });
        remember({ plannerChatId });
      },
      onSettled: (status, error) => {
        this.settleDelivery(deliveryId, hook.id, status, error, startedAt);
      },
    };
  }

  private settleDelivery(
    deliveryId: string,
    webhookId: string | null,
    status: 'succeeded' | 'failed',
    error: string | null,
    startedAt?: number,
    reason?: string | null,
  ): void {
    // PA-199: never overwrite an already-settled terminal delivery row (or its
    // parent webhook's `last_delivery_*`). Only `starting` / `running` (or
    // `queued` when invalidated while waiting) may settle here.
    const current = readWebhookDelivery(this.db, deliveryId);
    if (
      !current ||
      (current.status !== 'starting' && current.status !== 'running' && current.status !== 'queued')
    ) {
      this.executor.detachRun(deliveryId);
      this.releaseTree(deliveryId);
      return;
    }
    this.executor.detachRun(deliveryId);
    updateWebhookDelivery(this.db, deliveryId, {
      status,
      error,
      ...(reason !== undefined && reason !== null ? { reason } : {}),
      finished_at: this.now(),
    });
    // The turn is over, so the working tree is free. Done here rather than only
    // in the sink so *every* way a delivery can end releases it — including the
    // sweep closing out a session that died without a `turn_complete`.
    this.releaseTree(deliveryId);
    if (webhookId !== null) {
      updateWebhook(this.db, webhookId, {
        // A delivery that failed before its session existed never reached
        // `onSessionStarted`, and it still arrived when it arrived.
        last_delivery_at: startedAt ?? this.now(),
        last_delivery_status: status,
        last_error: error,
      });
    }
    // PA-30: done here rather than only in the sink's `onSettled` so *every*
    // way a delivery can fail — the async settle, and the sweep closing out a
    // session that died without a `turn_complete` — gets the same self-heal.
    this.forgetDeadCachedConversation(deliveryId, webhookId, status);
  }

  /**
   * PA-30: forget a per-issue conversation whose cached session can no longer
   * be resumed, once the delivery that just tried to resume it has failed.
   *
   * The wedge this removes: a `webhook_issue_sessions` row whose
   * `agent_session_id` no longer resolves — it names a transcript that is gone,
   * a session killed before it became durably resumable, or (the reported
   * case) an id that never belonged to the agent now matching the row, left
   * behind by a pre-PA-30 resume failure. The row's agent matches, so every
   * later delivery for the subject tries the same resume and fails the same
   * way, forever; nothing else ever rewrites the row, because the failed run
   * was its only writer.
   *
   * Narrow on purpose, so a transient failure never fragments a live
   * conversation. It fires only when this delivery *resumed* the cached
   * conversation — its `agent_session_id` is the cached one, and the row
   * predates the delivery, so a fresh run that fails keeps its own row — and
   * the conversation's session is no longer alive. A session that is still
   * running is the follow-up case, not a dead end.
   *
   * The liveness answer has one timing trap (fixed against the reported
   * recurrence): a resume that dies during its first turn settles the delivery
   * *before* the session's status has flipped to `error` — the flip happens in
   * the same synchronous stack, right after the error `turn_complete` that
   * carries the settle. `isAlive` therefore reads a dying session as `running`
   * at exactly the moment this runs. When that happens the check is deferred
   * one tick (see below) so it sees the session's final status.
   */
  private forgetDeadCachedConversation(
    deliveryId: string,
    webhookId: string | null,
    status: 'succeeded' | 'failed',
    /**
     * Set on the one re-check scheduled from the `isAlive` branch below. The
     * flag (rather than a bare recursive call) is what stops a genuinely live
     * session — which the re-check still finds alive — from re-scheduling
     * forever.
     */
    deferred = false,
  ): void {
    if (status !== 'failed' || webhookId === null) return;
    const hook = readWebhook(this.db, webhookId);
    if (hook === null || hook.conversation_mode !== 'per-issue') return;
    const delivery = readWebhookDelivery(this.db, deliveryId);
    // A pocket run's durable handle is its chat, which a failed run does not
    // invalidate the same way — this self-heal is for the coding-session wedge.
    if (delivery === null || delivery.issue_key === null || delivery.agent_session_id === null) {
      return;
    }
    // PA-171: a remote conversation's liveness is the target's to judge; a
    // gone one is dropped by `startRemoteRun` when the target says so.
    if ((delivery.remote_host_id ?? null) !== null) return;
    const cached = readWebhookIssueSession(this.db, webhookId, delivery.issue_key);
    if (cached === null) return;
    if (cached.agent_session_id !== delivery.agent_session_id) return;
    // The row predates this delivery? If not, this delivery created it, and a
    // failed first run is not evidence the conversation is unresumable.
    if (cached.created_at >= delivery.received_at) return;
    if (this.executor.isAlive(cached.session_id)) {
      // A resume of a dead `agent_session_id` fails *during the session's
      // first turn*, and the run settles inside that turn's teardown: the
      // structured session emits its synthetic error `turn_complete` (which
      // reaches us here through the sink) and only then, in the same
      // synchronous stack, flips its status to `error` in `finish()`. So at
      // this instant `isAlive` reads the dying session as still `running`, and
      // a plain `return` would strand the poisoned row forever — every later
      // delivery resumes the same dead id and fails the same way (the exact
      // PA-30 recurrence reported against the first cut of this fix).
      //
      // Re-check once on the next tick, by which time the status flip has
      // happened: a session that died with the failed resume is now reported
      // dead and the row is forgotten, while a genuinely live session — a
      // transient error on a follow-up into a running conversation — is still
      // alive and the row is kept. Exactly one deferral, and no listener is
      // left on the session: a session that fails a turn but lives on, and
      // only *exits* later, must not revisit this decision, or the row for a
      // perfectly resumable conversation would be dropped on an unrelated exit.
      if (deferred) return;
      setImmediate(() => {
        if (this.stopped) return;
        this.forgetDeadCachedConversation(deliveryId, webhookId, status, true);
      });
      return;
    }
    deleteWebhookIssueSession(this.db, webhookId, delivery.issue_key);
    this.opts.logger?.info(
      {
        webhook: webhookId,
        delivery: deliveryId,
        subject: delivery.issue_key,
        agent: cached.agent,
        agentSessionId: cached.agent_session_id,
      },
      'webhook per-issue conversation forgotten: its cached session id no longer resumes',
    );
  }

  /**
   * Hand back the working tree a delivery was holding, if any.
   *
   * Keyed on what was actually granted rather than re-derived from the row: a
   * delivery that ran without ever queueing still holds its tree, and a late
   * release must not evict whatever took its place — `RunQueue.release` checks
   * the holder before clearing.
   */
  private releaseTree(deliveryId: string): void {
    const key = this.heldKeys.get(deliveryId);
    if (key === undefined) return;
    this.heldKeys.delete(deliveryId);
    this.queue.release(key, deliveryId);
  }

  /** Close out a queued delivery by id, when the hook row may be gone. */
  private closeDeliveryById(
    deliveryId: string,
    status: WebhookDeliveryStatus,
    reason: string,
  ): void {
    const now = this.now();
    updateWebhookDelivery(this.db, deliveryId, {
      status,
      reason,
      finished_at: now,
      queued_at: null,
      queued_spec_json: null,
    });
  }

  /**
   * Take a queued delivery out of the queue, or move it to the front of its
   * own line.
   *
   * `front` deliberately cannot jump the *tree* — it only reorders waiters, and
   * still waits for the directory. Bypassing occupancy is the hazard this
   * feature exists to prevent, so there is no route that does it for a webhook;
   * the only override lives on a human's own prompt, where a human is present
   * to own the consequence.
   */
  resolveQueued(deliveryId: string, action: 'cancel' | 'front'): boolean {
    if (action === 'cancel') return this.queue.cancel(deliveryId);
    const reordered = this.queue.moveToFront(deliveryId);
    // `queued_at` *is* the order — it is what `pending()` re-sorts by at boot —
    // so a reorder that only moved the in-memory copy would silently revert on
    // the next restart.
    if (reordered !== null) updateWebhookDelivery(this.db, deliveryId, { queued_at: reordered });
    return reordered !== null;
  }

  /**
   * The shared queue, for the other producers.
   *
   * This service happens to construct it (it was the first caller, exactly as
   * it was for `RunExecutor`), but it does not own the trees — a human's queued
   * prompt has to be ordered against a delivery, so both go through this one
   * instance.
   */
  get runQueue(): RunQueue {
    return this.queue;
  }

  /** PA-171: the routing store, for the planner's `update_webhook` validation. */
  get routing(): WebhookRoutingStore | undefined {
    return this.opts.webhookRouting;
  }

  /** 1-based place in line, or null when this delivery is not waiting. */
  queuePositionOf(deliveryId: string): number | null {
    return this.queue.positionOf(deliveryId);
  }

  /**
   * Everything waiting right now, keyed by the working tree it waits on.
   *
   * Read by `ProjectService` to draw the synthetic "Queued" group. Built from
   * the live queue rather than from the rows, because a *position* is a fact
   * about the other waiters and persisting it would mean rewriting every row
   * each time one is granted.
   */
  queuedByTree(): Map<string, QueuedRunSummary[]> {
    const byTree = new Map<string, QueuedRunSummary[]>();
    const preInitRankByTree = new Map<string, number>();
    for (const row of readQueuedWebhookDeliveries(this.db)) {
      if (row.queue_key === null) continue;
      let position = this.queue.positionOf(row.id);
      if (position === null) {
        // Before `startQueue()` adopts persisted rows (during initial boot
        // spacing), still surface complete persisted `queued` deliveries so
        // waiting work is visible immediately on boot.
        if (!this.queueStarted && row.queued_spec_json !== null) {
          const nextRank = (preInitRankByTree.get(row.queue_key) ?? 0) + 1;
          preInitRankByTree.set(row.queue_key, nextRank);
          position = this.queue.depth(row.queue_key) + nextRank;
        } else {
          // Not in the live queue after init means it is mid-transition (just
          // granted, or adopted-and-failed); the row will settle on its own.
          continue;
        }
      }
      const list = byTree.get(row.queue_key) ?? [];
      const hook = row.webhook_id !== null ? readWebhook(this.db, row.webhook_id) : null;
      // PA-27: a `per-issue` waiter with a cached conversation for this issue
      // is not a second run — it is that same conversation's next turn,
      // delayed by the tree. Without this, `ProjectService` had no way to
      // learn the two rows (the existing chat, and this "Queued" placeholder)
      // name one conversation, and rendered the issue twice.
      let resumesConversationId =
        hook !== null && hook.conversation_mode === 'per-issue' && row.issue_key !== null
          ? (this.issueConversationFor(hook, row.issue_key, row.agent, null)?.agent_session_id ?? null)
          : null;
      let queuedSessionId: string | null = null;
      if (row.routed_to_pushing_session === 1 && row.queued_spec_json) {
        try {
          const parsedFrozen = JSON.parse(row.queued_spec_json) as FrozenRun;
          if (parsedFrozen.spec.kind === 'push-session') {
            resumesConversationId =
              parsedFrozen.spec.run.targetAgentSessionId ?? resumesConversationId;
            queuedSessionId = parsedFrozen.spec.run.targetSessionId;
          }
        } catch {
          /* ignore malformed queued_spec_json */
        }
      }
      list.push({
        id: row.id,
        kind: 'webhook',
        // The issue/plan key is what identifies the waiting work to a human;
        // the webhook's own name is on the row beside it anyway.
        title: row.issue_key ?? row.webhook_name,
        webhookId: row.webhook_id,
        webhookName: row.webhook_name,
        sessionId: queuedSessionId,
        agent: row.agent,
        agentDisplayName: this.opts.agents.get(row.agent)?.displayName ?? row.agent,
        position,
        queuedAt: row.queued_at ?? row.received_at,
        skipPermissionsEnabled: row.skip_permissions_enabled === 1,
        resumesConversationId,
      });
      byTree.set(row.queue_key, list);
    }
    for (const [, list] of byTree) list.sort((a, b) => a.position - b.position);
    return byTree;
  }

  /** Close out a delivery that will never run, and stamp the webhook. */
  private closeDelivery(
    hook: WebhookRow,
    deliveryId: string,
    status: WebhookDeliveryStatus,
    reason: string,
  ): void {
    const now = this.now();
    updateWebhookDelivery(this.db, deliveryId, {
      status,
      reason,
      finished_at: now,
    });
    updateWebhook(this.db, hook.id, {
      last_delivery_at: now,
      last_delivery_status: status,
      // A filtered delivery is not an error; recording it as one would make the
      // row read red for doing exactly what it was configured to do.
      last_error: null,
    });
  }

  /**
   * PA-10: which agent this delivery actually runs, and whether it is a Pocket
   * Agent.
   *
   * Split out of `specFor` because the answer is needed *before* a spec can be
   * built — the two kinds of run take different spec types — and because it is
   * needed a second time by `startRun`, which has to choose between
   * `executor.start` and `executor.startPocketAgent`. Computing it once here
   * also means the Jira-label override is applied identically on both paths.
   *
   * `resolveLabelOverrides` can move a delivery *across* the boundary in either
   * direction: `agent:pocket-release-notes` on a webhook configured with
   * `claude` turns that delivery into a pocket run, and `agent:claude` on a
   * pocket-configured webhook turns it back into a coding run. That is the
   * feature the ticket asked for ("The Jira tag should support pocket agent
   * too"), and it is why nothing downstream may assume the run kind from the
   * *saved* `hook.agent`.
   */
  private resolveAgent(
    hook: WebhookRow,
    facts: AnyEventFacts,
  ): { agent: string; model: string | null; plannerWorkspaceId: string | null } {
    const type = hook.type as WebhookType;
    let agent = hook.agent;
    let model = hook.model;

    if (hook.auto_select_agent_model === 1 && (type === 'jira' || type === 'forgejo-issue')) {
      const issueLabels =
        type === 'jira'
          ? (facts as JiraEventFacts).labels
          : (facts as ForgejoIssueEventFacts).labels;
      if (Array.isArray(issueLabels) && issueLabels.length > 0) {
        const availableAgents = this.opts.agents.list().map((a) => a.id);
        const pocketAgents = this.opts.plannerWorkspaces.list().map((w) => ({ id: w.id, name: w.name }));
        // `id` is already the full `custom-claude:<slug>-<hex>` agent id (see
        // `CustomClaudeProviderSummary`), unlike `pocketAgents` above.
        const customProviders = this.opts.customClaudeProviders
          .list()
          .map((p) => ({ id: p.id, name: p.name }));

        // First pass: resolve agent override to determine which model catalog to query
        const agentOverrides = resolveLabelOverrides(
          issueLabels,
          availableAgents,
          pocketAgents,
          undefined,
          undefined,
          customProviders,
        );
        const effectiveAgent = agentOverrides.agent ?? agent;
        const pocketId = parsePocketAgentId(effectiveAgent);

        let availableModels: { value: string; displayName?: string; resolvedModel?: string }[] = [];
        let defaultModel: string | null = null;

        if (pocketId) {
          const pModels = readPlannerModels(this.db).filter((m) =>
            plannerModelHasCapability(m, 'chat'),
          );
          availableModels = pModels.map((m) => ({
            value: m.id,
            displayName: m.label,
            resolvedModel: m.modelId,
          }));
          defaultModel = this.opts.plannerWorkspaces.list().find((w) => w.id === pocketId)?.defaultModelId ?? null;
        } else {
          const defaults = readAgentDefaults(this.db, effectiveAgent);
          if (defaults?.models_json) {
            try {
              availableModels = JSON.parse(defaults.models_json);
            } catch {
              /* ignore parse errors */
            }
          }
          defaultModel = defaults?.model ?? null;
        }

        const overrides = resolveLabelOverrides(
          issueLabels,
          availableAgents,
          pocketAgents,
          availableModels,
          defaultModel,
          customProviders,
        );
        if (overrides.agent) agent = overrides.agent;
        if (overrides.model) model = overrides.model;
      }
    }

    return { agent, model, plannerWorkspaceId: parsePocketAgentId(agent) };
  }

  /**
   * PA-39: the directory policy this *delivery* runs under, and whether the
   * `skip-queue` label is why.
   *
   * A no-op — the configured policy, unchanged — unless all three hold: the
   * webhook has explicitly opted in (`skip_queue_label_enabled`), the
   * delivery is Jira (Bamboo has no labels), and the configured policy is
   * still `'queue'` (a webhook already `'allow'` has nothing for the label to
   * override, and reporting `skippedByLabel` there would claim credit for a
   * bypass that didn't happen — see `FrozenRun.skippedByLabel`'s doc comment).
   */
  private resolveDirectoryPolicy(
    hook: WebhookRow,
    facts: AnyEventFacts,
  ): { policy: WebhookDirectoryPolicy; skippedByLabel: boolean } {
    const configured = hook.directory_policy as WebhookDirectoryPolicy;
    if (
      configured === 'allow' ||
      hook.skip_queue_label_enabled !== 1 ||
      (hook.type !== 'jira' && hook.type !== 'forgejo-issue')
    ) {
      return { policy: configured, skippedByLabel: false };
    }
    const labels =
      hook.type === 'jira'
        ? (facts as JiraEventFacts).labels ?? []
        : (facts as ForgejoIssueEventFacts).labels ?? [];
    const labelled = hasSkipQueueLabel(labels);
    return labelled ? { policy: 'allow', skippedByLabel: true } : { policy: configured, skippedByLabel: false };
  }

  /**
   * The spec for a Pocket Agent run. No worktree, no branch, no cwd: a planner
   * workspace is app-owned scratch space that the planner's own tools write to
   * directly, so `worktreeMode` and `effort` are simply not expressible here
   * and are ignored rather than silently reinterpreted.
   */
  private pocketSpecFor(
    hook: WebhookRow,
    facts: AnyEventFacts,
    plannerWorkspaceId: string,
    model: string | null,
  ): Omit<PocketRunSpec, 'prompt'> {
    return {
      plannerWorkspaceId,
      title: titleOf(hook.name, hook.type as WebhookType, facts),
      skipPermissions: hook.skip_permissions === 1,
      model,
    };
  }

  /**
   * Build the run, and say which working tree two deliveries could collide in.
   *
   * `sharedTree` is the queue's whole input, and it is null far more often than
   * not. A run that mints its *own* directory has nothing to contend for, and
   * keying it would serialize exactly the per-branch parallelism worktrees
   * exist to provide:
   *
   * - `none` — runs directly in the routed project folder, so every delivery
   *   of that route collides. Shared.
   * - `new-branch` with a Jira component — `resolveComponentBranchName` is
   *   deterministic (`feature/<component>`) and `reuseExisting` is on, so two
   *   different issues in one component deliberately land in one worktree.
   *   Shared, and the case the ticket was filed about.
   * - `new-branch` without one — `mintBranchName` carries a timestamp and three
   *   random bytes. Private.
   * - `current-branch` — mints `wt/<base>-<rand>`; git refuses to check one
   *   branch out twice anyway. Private.
   */
  private specFor(
    hook: WebhookRow,
    facts: AnyEventFacts,
    cwd: string,
  ): { spec: Omit<RunSpec, 'prompt'>; sharedTree: string | null; sharedBranchName: string | null } {
    const type = hook.type as WebhookType;
    const subjectKey = subjectKeyOf(type, facts);
    let worktreeBranchName = mintBranchName(`${hook.name}-${subjectKey}`, 'UTC', this.now(), 'webhook');
    let branchIsShared = false;

    if (type === 'jira') {
      const jFacts = facts as JiraEventFacts;
      const componentBranch = resolveComponentBranchName(jFacts.component);
      if (componentBranch !== null) {
        worktreeBranchName = componentBranch;
        branchIsShared = true;
      }
    }

    const worktree: RunSpec['worktree'] =
      hook.worktree_mode === 'new-branch'
        ? {
            mode: 'new-branch',
            branchName: worktreeBranchName,
          }
        : hook.worktree_mode === 'current-branch'
          ? { mode: 'current-branch' }
          : { mode: 'none' };

    const title = titleOf(hook.name, type, facts);

    const { agent: effectiveAgent, model: effectiveModel } = this.resolveAgent(hook, facts);

    const sharedTree =
      hook.worktree_mode === 'none'
        ? treeRootOf(cwd)
        : hook.worktree_mode === 'new-branch' && branchIsShared
          ? treeRootOf(worktreePathFor(cwd, worktreeBranchName))
          : null;

    return {
      spec: {
        cwd,
        agent: effectiveAgent,
        title,
        skipPermissions: hook.skip_permissions === 1,
        model: effectiveModel,
        ...(hook.effort_set === 1 ? { effort: hook.effort } : {}),
        worktree,
        notStructuredMessage:
          'A webhook run needs a structured session, but a terminal one was created.',
      },
      sharedTree,
      sharedBranchName: hook.worktree_mode === 'new-branch' && branchIsShared ? worktreeBranchName : null,
    };
  }

  private renderPrompt(
    hook: WebhookRow,
    deliveryId: string,
    payload: unknown,
    routeKey?: string | null,
    facts?: AnyEventFacts,
  ): { text: string; truncated: boolean } {
    const type = hook.type as WebhookType;
    const extra = { webhookName: hook.name, deliveryId, agentIdentity: hook.agent_identity };
    // A fresh nonce per delivery: a fixed one would eventually appear in an
    // issue description or a commit message, and the fence would then be
    // closable from inside.
    const nonce = crypto.randomBytes(8).toString('hex');

    if (type === 'bamboo') {
      const template = resolvePromptTemplateByBuildState(
        this.promptTemplateMapFor(hook) as BambooPromptTemplateMapEntry[],
        hook.prompt_template,
        routeKey ?? null,
      );
      const result = renderBambooTemplate(template, bambooTemplateVariables(payload, extra), { nonce });
      return { text: result.text, truncated: result.truncated };
    }

    if (type === 'forgejo-actions') {
      const fjFacts = facts as ForgejoActionsEventFacts | undefined;
      const template = resolvePromptTemplateByForgejoBuildState(
        this.promptTemplateMapFor(hook) as ForgejoActionsPromptTemplateMapEntry[],
        hook.prompt_template,
        routeKey ?? fjFacts?.buildState ?? null,
      );
      const result = renderForgejoActionsTemplate(
        template,
        forgejoActionsTemplateVariables(payload, {
          ...extra,
          headerEvent: fjFacts?.event ?? null,
          resolvedState: fjFacts?.buildState ?? null,
        }),
        { nonce },
      );
      return { text: result.text, truncated: result.truncated };
    }

    if (type === 'forgejo-issue') {
      const fjFacts = facts as ForgejoIssueEventFacts | undefined;
      const template = resolvePromptTemplateByForgejoLabels(
        this.promptTemplateMapFor(hook) as ForgejoIssuePromptTemplateMapEntry[],
        hook.prompt_template,
        fjFacts?.labels ?? [],
      );
      const result = renderForgejoIssueTemplate(
        template,
        forgejoIssueTemplateVariables(payload, {
          ...extra,
          headerEvent: fjFacts?.baseEvent ?? null,
        }),
        { nonce },
      );
      return { text: result.text, truncated: result.truncated };
    }

    const template = resolvePromptTemplate(
      this.promptTemplateMapFor(hook) as JiraPromptTemplateMapEntry[],
      hook.prompt_template,
      routeKey ?? null,
    );
    const result = renderJiraTemplate(template, jiraTemplateVariables(payload, extra), { nonce });
    return { text: result.text, truncated: result.truncated };
  }

  // -------------------------------------------------------------------------
  // Caps
  // -------------------------------------------------------------------------

  /**
   * Why this delivery cannot start right now, or null if it can.
   *
   * `selfId` is excluded from every count, and that exclusion is load-bearing.
   * Unlike a cron firing, a delivery's own row is inserted *before* the caps are
   * checked — it has to be, because the insert is the idempotency claim — so a
   * row in `starting` with no session yet is this very delivery. Counting it
   * would make every single delivery throttle itself.
   */
  private capReason(hook: WebhookRow, selfId: string): string | null {
    const mine = readActiveWebhookDeliveries(this.db, hook.id).filter(
      (d) => d.id !== selfId && this.isRunActive(d),
    ).length;
    if (mine >= hook.max_concurrent) {
      return `This webhook already has ${mine} run${mine === 1 ? '' : 's'} in progress (limit ${hook.max_concurrent}).`;
    }

    const budget = Math.max(1, this.opts.maxSessions - RESERVED_HUMAN_SESSIONS);
    // Counted across every webhook, minus this delivery's own row.
    const others = Math.max(0, countActiveWebhookDeliveries(this.db) - 1);
    if (others >= budget) {
      return `Webhook runs are capped at ${budget} so ${RESERVED_HUMAN_SESSIONS} session slots stay free for you.`;
    }
    return null;
  }

  /**
   * A row with no session yet counts as active: nothing escapes `startRun` with
   * the row open, so this is a delivery still mid-composite.
   */
  private isRunActive(row: WebhookDeliveryRow): boolean {
    // PA-171: a remote run is active for as long as its row is open — that is
    // what lets it count against this webhook's own cap and echo detection.
    // Its liveness is the target's to report, through the wait loop, never
    // inferred here.
    if ((row.remote_host_id ?? null) !== null || (row.remote_ref ?? null) !== null) return true;
    // PA-10: a pocket run has no session, so the "no session yet" shortcut
    // below would make one look active forever — including one parked on an
    // approval that nobody will ever answer after a restart. Liveness for a
    // pocket run is asked of the executor instead, which is still the *session*
    // discipline (ask, never time out), just of the only thing there is to ask.
    if (this.opts.reviewLoops?.isDeliveryLive(row.id)) return true;
    if (this.opts.epicOrchestrations?.isDeliveryLive(row.id)) return true;
    if (row.planner_chat_id !== null) return this.executor.isPocketRunAlive(row.id);
    return row.session_id === null || this.executor.isAlive(row.session_id);
  }

  /**
   * PA-197: summarise open and recently settled webhook runs for `issueKey`
   * across *every* webhook on this server, excluding the delivery currently
   * being evaluated (`selfId`).
   *
   * Any webhook's run on the same issue can post comments under the shared
   * agent Jira account, so echo detection checks server-wide rather than only
   * the receiving webhook.
   */
  private issueRunActivityFor(issueKey: string, selfId: string | null): JiraIssueRunActivity {
    const openRows = readOpenWebhookDeliveriesForIssue(this.db, issueKey, selfId);
    const hasOpenDelivery =
      openRows.some((row) => this.isRunActive(row)) ||
      (this.opts.reviewLoops?.hasLiveLoopForIssue(issueKey) ?? false) ||
      (this.opts.epicOrchestrations?.hasLiveOrchestrationForIssue(issueKey) ?? false);
    const lastDeliverySettledAt = hasOpenDelivery
      ? null
      : readLastSettledWebhookDeliveryAtForIssue(this.db, issueKey, selfId);
    const lastLoopSettledAt = hasOpenDelivery
      ? null
      : (this.opts.reviewLoops?.lastSettledAtForIssue(issueKey) ?? null);
    const lastEpicSettledAt = hasOpenDelivery
      ? null
      : (this.opts.epicOrchestrations?.lastSettledAtForIssue(issueKey) ?? null);
    const settledCandidates = [lastDeliverySettledAt, lastLoopSettledAt, lastEpicSettledAt].filter(
      (v): v is number => v !== null,
    );
    const lastSettledAt =
      settledCandidates.length > 0 ? Math.max(...settledCandidates) : null;
    return {
      hasOpenDelivery,
      lastSettledAt,
      now: this.now(),
    };
  }

  /**
   * As `capReason`, this must exclude the delivery doing the asking.
   *
   * Queued rows count as active here, and deliberately *not* in `capReason`.
   * The two questions differ: a cap asks "how much is running" (a waiter runs
   * nothing and holds no session, so counting it would let a queue throttle
   * itself), while the overlap policy asks "is there already work for this
   * conversation" — and a `skip` webhook whose previous delivery is merely
   * *waiting* must still skip, or a third delivery would jump the line and run
   * ahead of the one already in it.
   */
  private hasActiveRunFor(
    hook: WebhookRow,
    conversationKey: string,
    selfId: string,
  ): boolean {
    const rows = [
      ...readActiveWebhookDeliveries(this.db, hook.id),
      ...readQueuedWebhookDeliveries(this.db, hook.id),
    ].filter((d) => d.id !== selfId && (d.status === 'queued' || this.isRunActive(d)));
    if (hook.conversation_mode !== 'per-issue') return rows.length > 0;
    if (this.opts.reviewLoops?.hasLiveLoopForWebhookIssue(hook.id, conversationKey, selfId)) return true;
    if (this.opts.epicOrchestrations?.hasLiveOrchestrationForWebhookIssue(hook.id, conversationKey, selfId)) {
      return true;
    }
    return rows.some((d) => d.issue_key === conversationKey);
  }

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------

  private verify(
    hook: WebhookRow,
    input: { rawBody: Buffer; signatureHeader: string | null; bearerToken: string | null },
  ): { state: WebhookSignatureState } {
    if (hook.auth_mode === 'bearer') {
      if (input.bearerToken === null || hook.auth_token_hash === null) return { state: 'missing' };
      return {
        state: safeTokenEqual(hook.auth_token_hash, sha256(Buffer.from(input.bearerToken, 'utf8')))
          ? 'valid'
          : 'invalid',
      };
    }

    if (input.signatureHeader === null) return { state: 'missing' };
    const [algo, presented] = splitSignature(input.signatureHeader);
    if (algo !== 'sha256' || presented === '') return { state: 'invalid' };
    const expected = crypto
      .createHmac('sha256', hook.secret)
      .update(input.rawBody)
      .digest('hex');
    // `safeTokenEqual` sha256s both sides before comparing, which is exactly the
    // trick needed here: `timingSafeEqual` throws on a length mismatch, and
    // hashing first means a truncated or non-hex signature is a mismatch rather
    // than an exception, and leaks no length.
    return { state: safeTokenEqual(expected, presented.toLowerCase()) ? 'valid' : 'invalid' };
  }

  // -------------------------------------------------------------------------
  // Row helpers
  // -------------------------------------------------------------------------

  private blankRow(hook: WebhookRow, id: string): WebhookDeliveryRow {
    return {
      id,
      webhook_id: hook.id,
      webhook_name: hook.name,
      agent: hook.agent,
      status: 'starting',
      trigger: 'delivery',
      body_hash: null,
      delivery_header: null,
      event: null,
      event_type: null,
      issue_key: null,
      project_key: null,
      actor: null,
      signature_state: 'skipped',
      // Copied now, so history records what this delivery actually ran with even
      // after the toggle is changed.
      skip_permissions_enabled: hook.skip_permissions,
      // PA-39: corrected in `dispatch()` once the label is actually evaluated
      // (step 8) — false here is right for every delivery that never reaches
      // that far (rejected, invalid, duplicate, filtered).
      queue_skipped_by_label: 0,
      payload_json: null,
      payload_bytes: 0,
      payload_truncated: 0,
      rendered_prompt: null,
      reason: null,
      received_at: this.now(),
      started_at: null,
      finished_at: null,
      session_id: null,
      agent_session_id: null,
      planner_chat_id: null,
      cwd: null,
      error: null,
      queue_key: null,
      queued_at: null,
      queued_spec_json: null,
    };
  }

  /**
   * Record a call that matched no runnable webhook — an unknown slug, or a
   * real one that is disabled. Never allowed to throw: this runs on the one
   * unauthenticated route in the server, right before an identical 404 either
   * way, and a logging failure here must not turn that into a 500 — nothing
   * may answer 5xx once the body has been read.
   *
   * No payload, signature or header is stored, only the slug (truncated —
   * there is no length cap upstream, and the caller controls this string
   * entirely) and, when `hook` is a real-but-disabled webhook, which one.
   */
  private recordHit(rawSlug: string, hook: WebhookRow | null): void {
    try {
      insertWebhookHit(this.db, {
        id: crypto.randomUUID(),
        slug: sanitizeSlugForLog(rawSlug),
        webhook_id: hook?.id ?? null,
        webhook_name: hook?.name ?? null,
        reason: hook === null ? 'unknown_slug' : 'disabled',
        received_at: this.now(),
      });
    } catch (err) {
      this.opts.logger?.warn({ err }, 'failed to record an unmatched webhook hit');
    }
  }

  /** Insert an already-terminal delivery (rejected / invalid). */
  private recordTerminal(
    hook: WebhookRow,
    d: {
      status: WebhookDeliveryStatus;
      signatureState: WebhookSignatureState;
      reason: string;
      payload: string | null;
      payloadBytes: number;
      deliveryHeader: string | null;
      bodyHash: string | null;
    },
  ): string {
    const id = crypto.randomUUID();
    const now = this.now();
    try {
      insertWebhookDelivery(this.db, {
        ...this.blankRow(hook, id),
        status: d.status,
        signature_state: d.signatureState,
        reason: d.reason,
        payload_json: d.payload,
        payload_bytes: d.payloadBytes,
        body_hash: d.bodyHash,
        delivery_header: d.deliveryHeader,
        received_at: now,
        finished_at: now,
      });
    } catch (err) {
      // A duplicate here is not worth failing the response over: the point of
      // the row is the audit trail, and one already exists.
      if (!isUniqueViolation(err)) throw err;
      return id;
    }
    updateWebhook(this.db, hook.id, {
      last_delivery_at: now,
      last_delivery_status: d.status,
      last_error: d.reason,
    });
    return id;
  }

  private invalid(
    hook: WebhookRow,
    input: { rawBody: Buffer; deliveryHeader: string | null },
    reason: string,
  ): DeliveryOutcome {
    const id = this.recordTerminal(hook, {
      status: 'invalid',
      signatureState: 'valid',
      reason,
      payload: this.storablePayloadRaw(hook, input.rawBody),
      payloadBytes: input.rawBody.byteLength,
      deliveryHeader: input.deliveryHeader,
      bodyHash: sha256(input.rawBody),
    });
    return { status: 'invalid', httpStatus: 400, deliveryId: id, sessionId: null, reason, duplicate: false };
  }

  private storablePayload(hook: WebhookRow, payload: unknown): string | null {
    if (hook.store_payloads !== 1) return null;
    const scrubbed = scrubSecrets(payload);
    const json = JSON.stringify(scrubbed, null, 2) ?? '';
    return json.length > MAX_STORED_PAYLOAD_BYTES ? json.slice(0, MAX_STORED_PAYLOAD_BYTES) : json;
  }

  private storablePayloadRaw(hook: WebhookRow, raw: Buffer): string | null {
    if (hook.store_payloads !== 1) return null;
    return raw.toString('utf8').slice(0, MAX_STORED_PAYLOAD_BYTES);
  }

  /**
   * When a `forgejo-actions` webhook receives `action_run_success` (or `workflow_run`
   * with conclusion `success`) instead of Forgejo's native `action_run_recover`,
   * check whether the most recent prior delivery for `(hook.id, subjectKey)` was
   * `Failed` — if so, promote `buildState` to `'Recovered'` so "build failed and
   * first success" works seamlessly regardless of which Forgejo checkbox was ticked.
   */
  private maybePromoteForgejoFirstSuccess(hook: WebhookRow, facts: AnyEventFacts): AnyEventFacts {
    if (hook.type !== 'forgejo-actions') return facts;
    const fj = facts as ForgejoActionsEventFacts;
    if (fj.buildState !== 'Successful') return facts;
    const prev = this.db
      .prepare(
        `SELECT event_type FROM webhook_deliveries
          WHERE webhook_id = ? AND issue_key = ?
            AND status NOT IN ('rejected', 'invalid', 'duplicate')
          ORDER BY received_at DESC LIMIT 1`,
      )
      .get(hook.id, fj.subjectKey) as { event_type: string | null } | undefined;
    if (prev?.event_type === 'Failed') {
      return { ...fj, buildState: 'Recovered' };
    }
    return facts;
  }

  private filterFor(hook: WebhookRow): AnyWebhookFilter {
    try {
      const parsed = JSON.parse(hook.filter_json);
      const schema =
        hook.type === 'bamboo'
          ? BambooWebhookFilterSchema
          : hook.type === 'forgejo-actions'
            ? ForgejoActionsWebhookFilterSchema
            : hook.type === 'forgejo-issue'
              ? ForgejoIssueWebhookFilterSchema
              : JiraWebhookFilterSchema;
      const result = schema.safeParse(parsed);
      return result.success ? result.data : {};
    } catch {
      // A filter we cannot read must not become "match everything": that would
      // turn a storage bug into an agent storm. An empty object is the same
      // thing, so the safe reading is the *opposite* — but there is no way to
      // express "block" here, so log loudly and treat it as unfiltered, which is
      // what the row literally says.
      this.opts.logger?.warn({ webhook: hook.id }, 'webhook filter JSON is unreadable');
      return {};
    }
  }

  /**
   * `project_map_json` holds `JiraProjectMapEntry[]` (`{ projectKey, cwd }`)
   * for `type: 'jira'`, `BambooPlanMapEntry[]` (`{ planKey, cwd }`) for
   * `type: 'bamboo'`, or `ForgejoRepoMapEntry[]` (`{ repo, cwd }`) for
   * `type: 'forgejo-actions' | 'forgejo-issue'` — the same column, reused
   * rather than migrated (see `db/index.ts`'s doc comment on the column).
   */
  private routeMapFor(hook: WebhookRow): AnyRouteMapEntry[] {
    try {
      const parsed = JSON.parse(hook.project_map_json) as unknown;
      return Array.isArray(parsed) ? (parsed as AnyRouteMapEntry[]) : [];
    } catch {
      // Same reasoning as `filterFor`: an unreadable map must not silently
      // become "no routing", which would run every project/plan in `hook.cwd`
      // — but there is no way to express "block everything" here either, so
      // log loudly and treat it as unrouted, which is what the row literally
      // says.
      this.opts.logger?.warn({ webhook: hook.id }, 'webhook route map JSON is unreadable');
      return [];
    }
  }

  private promptTemplateMapFor(hook: WebhookRow): AnyPromptTemplateMapEntry[] {
    try {
      const parsed = JSON.parse(hook.prompt_template_map_json) as unknown;
      return Array.isArray(parsed) ? (parsed as AnyPromptTemplateMapEntry[]) : [];
    } catch {
      this.opts.logger?.warn({ webhook: hook.id }, 'webhook prompt template map JSON is unreadable');
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Public API used by the routes
  // -------------------------------------------------------------------------

  list(): WebhookRow[] {
    return readWebhooks(this.db);
  }

  get(id: string): WebhookRow {
    const row = readWebhook(this.db, id);
    if (row === null) throw new WebhookServiceError('No such webhook.', 'not_found', 404);
    return row;
  }

  create(spec: WebhookSpec): { row: WebhookRow; secret: string; token?: string } {
    const now = this.now();
    const existing = readWebhookBySlug(this.db, spec.slug);
    if (existing !== null) {
      throw new WebhookServiceError('That path is already in use.', 'slug_taken', 409);
    }
    const secret = newSecret();
    const token = spec.authMode === 'bearer' ? newSecret() : undefined;
    const id = crypto.randomUUID();

    insertWebhook(this.db, {
      id,
      name: spec.name,
      slug: spec.slug.toLowerCase(),
      enabled: spec.enabled ? 1 : 0,
      type: spec.type,
      auth_mode: spec.authMode,
      secret,
      auth_token_hash: token !== undefined ? sha256(Buffer.from(token, 'utf8')) : null,
      secret_set_at: now,
      filter_json: JSON.stringify(spec.filter),
      project_map_json: JSON.stringify(
        spec.type === 'bamboo'
          ? spec.planMap
          : spec.type === 'forgejo-actions' || spec.type === 'forgejo-issue'
            ? spec.repoMap
            : spec.projectMap,
      ),
      prompt_template_map_json: JSON.stringify(spec.promptTemplateMap ?? []),
      review_loop_json:
        spec.type === 'jira' && spec.reviewLoop ? JSON.stringify(spec.reviewLoop) : null,
      epic_orchestration_json:
        spec.type === 'jira' && spec.epicOrchestration
          ? JSON.stringify(spec.epicOrchestration)
          : null,
      push_session_routing_json:
        (spec.type === 'bamboo' || spec.type === 'forgejo-actions') && spec.pushSessionRouting
          ? JSON.stringify(spec.pushSessionRouting)
          : null,
      cwd: spec.cwd,
      host_id: spec.hostId ?? null,
      agent: spec.agent,
      worktree_mode: spec.worktreeMode,
      model: spec.model,
      effort: spec.effort ?? null,
      effort_set: 'effort' in spec ? 1 : 0,
      skip_permissions: spec.skipPermissions ? 1 : 0,
      auto_select_agent_model: spec.autoSelectAgentModel ? 1 : 0,
      prompt_template: spec.promptTemplate,
      conversation_mode: spec.conversationMode,
      overlap_policy: spec.overlapPolicy,
      directory_policy: spec.directoryPolicy,
      skip_queue_label_enabled: spec.skipQueueLabelEnabled ? 1 : 0,
      agent_identity: spec.agentIdentity ?? '',
      auto_route: spec.autoRoute ?? 'suggest',
      max_concurrent: spec.maxConcurrent,
      store_payloads: spec.storePayloads ? 1 : 0,
      created_at: now,
      updated_at: now,
      last_delivery_at: null,
      last_delivery_status: null,
      last_error: null,
    });

    return { row: this.get(id), secret, ...(token !== undefined ? { token } : {}) };
  }

  update(id: string, patch: Partial<WebhookSpecCommon> & WebhookSpecConfigPatch): WebhookRow {
    const existing = this.get(id);
    if (patch.slug !== undefined && patch.slug.toLowerCase() !== existing.slug) {
      const clash = readWebhookBySlug(this.db, patch.slug);
      if (clash !== null && clash.id !== id) {
        throw new WebhookServiceError('That path is already in use.', 'slug_taken', 409);
      }
      this.opts.logger?.info(
        { webhook: id, from: existing.slug, to: patch.slug.toLowerCase() },
        'webhook path changed; upstream must be updated to match',
      );
    }

    // `routeMap` is generic on purpose: it lands in `project_map_json`
    // whichever provider's shape it is (`JiraProjectMapEntry[]` or
    // `BambooPlanMapEntry[]`) — see that column's doc comment in `db/index.ts`.
    updateWebhook(this.db, id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.slug !== undefined ? { slug: patch.slug.toLowerCase() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled ? 1 : 0 } : {}),
      ...(patch.filter !== undefined ? { filter_json: JSON.stringify(patch.filter) } : {}),
      ...(patch.routeMap !== undefined
        ? { project_map_json: JSON.stringify(patch.routeMap) }
        : {}),
      ...(patch.promptTemplateMap !== undefined
        ? { prompt_template_map_json: JSON.stringify(patch.promptTemplateMap) }
        : {}),
      ...(patch.reviewLoop !== undefined
        ? { review_loop_json: patch.reviewLoop ? JSON.stringify(patch.reviewLoop) : null }
        : {}),
      ...(patch.epicOrchestration !== undefined
        ? {
            epic_orchestration_json: patch.epicOrchestration
              ? JSON.stringify(patch.epicOrchestration)
              : null,
          }
        : {}),
      ...(patch.pushSessionRouting !== undefined
        ? {
            push_session_routing_json: patch.pushSessionRouting
              ? JSON.stringify(patch.pushSessionRouting)
              : null,
          }
        : {}),
      ...(patch.authMode !== undefined ? { auth_mode: patch.authMode } : {}),
      ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
      ...(patch.hostId !== undefined ? { host_id: patch.hostId } : {}),
      ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
      ...(patch.worktreeMode !== undefined ? { worktree_mode: patch.worktreeMode } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...('effort' in patch ? { effort: patch.effort ?? null, effort_set: 1 } : {}),
      ...(patch.skipPermissions !== undefined
        ? { skip_permissions: patch.skipPermissions ? 1 : 0 }
        : {}),
      ...(patch.autoSelectAgentModel !== undefined
        ? { auto_select_agent_model: patch.autoSelectAgentModel ? 1 : 0 }
        : {}),
      ...(patch.promptTemplate !== undefined ? { prompt_template: patch.promptTemplate } : {}),
      ...(patch.conversationMode !== undefined
        ? { conversation_mode: patch.conversationMode }
        : {}),
      ...(patch.overlapPolicy !== undefined ? { overlap_policy: patch.overlapPolicy } : {}),
      ...(patch.directoryPolicy !== undefined ? { directory_policy: patch.directoryPolicy } : {}),
      ...(patch.skipQueueLabelEnabled !== undefined
        ? { skip_queue_label_enabled: patch.skipQueueLabelEnabled ? 1 : 0 }
        : {}),
      ...(patch.agentIdentity !== undefined ? { agent_identity: patch.agentIdentity } : {}),
      ...(patch.autoRoute !== undefined ? { auto_route: patch.autoRoute } : {}),
      ...(patch.maxConcurrent !== undefined ? { max_concurrent: patch.maxConcurrent } : {}),
      ...(patch.storePayloads !== undefined
        ? { store_payloads: patch.storePayloads ? 1 : 0 }
        : {}),
      updated_at: this.now(),
    });
    return this.get(id);
  }

  /** Deleting keeps delivery history, the same discipline `cron_runs` records. */
  remove(id: string): { deliveriesKept: number } {
    const kept = readWebhookDeliveries(this.db, { webhookId: id, limit: 1_000_000 }).length;
    this.get(id);
    deleteWebhook(this.db, id);
    return { deliveriesKept: kept };
  }

  clearDeliveries(id: string): { removed: number } {
    this.get(id);
    // Take any waiters out of the queue *before* their rows go, or the queue
    // keeps a grant for work whose row no longer exists, and the tree stays
    // blocked. `cancel` reports through the store, which closes the row out —
    // harmless here, since the row is about to be deleted anyway.
    for (const row of readQueuedWebhookDeliveries(this.db, id)) this.queue.cancel(row.id);
    return { removed: deleteWebhookDeliveriesFor(this.db, id) };
  }

  /** Regenerate the secret. No grace period — see the editor's warning. */
  rotateSecret(id: string): { secret: string; token?: string; secretSetAt: number } {
    const hook = this.get(id);
    const secret = newSecret();
    const token = hook.auth_mode === 'bearer' ? newSecret() : undefined;
    const now = this.now();
    updateWebhook(this.db, id, {
      secret,
      auth_token_hash: token !== undefined ? sha256(Buffer.from(token, 'utf8')) : null,
      secret_set_at: now,
      updated_at: now,
    });
    this.opts.logger?.info({ webhook: id }, 'webhook secret rotated');
    return { secret, ...(token !== undefined ? { token } : {}), secretSetAt: now };
  }

  revealSecret(id: string): { secret: string; secretSetAt: number } {
    const hook = this.get(id);
    this.opts.logger?.info({ webhook: id }, 'webhook secret revealed');
    return { secret: hook.secret, secretSetAt: hook.secret_set_at };
  }

  deliveries(opts: {
    webhookId?: string;
    limit: number;
    includeNoise?: boolean;
  }): WebhookDeliveryRow[] {
    return readWebhookDeliveries(this.db, opts);
  }

  delivery(id: string): WebhookDeliveryRow {
    const row = readWebhookDelivery(this.db, id);
    if (row === null) throw new WebhookServiceError('No such delivery.', 'not_found', 404);
    return row;
  }

  /**
   * Run a payload through the identical pipeline with auth skipped.
   *
   * The `runNow` analogue, and essential: without it the only way to debug a
   * filter or a template is to make Jira send something, which is a slow loop
   * through someone else's admin UI.
   */
  async test(id: string, rawPayload?: string): Promise<DeliveryOutcome> {
    const hook = this.get(id);
    const type = hook.type as WebhookType;
    const text = rawPayload ?? JSON.stringify(samplePayloadForType(type));
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new WebhookServiceError('That is not valid JSON.', 'invalid_filter');
    }
    return this.runUnsigned(hook, text, payload, 'test', null);
  }

  /**
   * Re-run a delivery's stored payload as a new delivery (PA-125).
   *
   * A sibling of `test`, not a resurrection of the old row: the failed row
   * stays exactly as it was, as history, and the retry is a fresh row with
   * `trigger: 'retry'` and `retry_of` pointing back. Its `body_hash` is null
   * like a test's, so a retry never touches the idempotency claim — the replay
   * invariant is about *network* deliveries, and this one is a signed-in human
   * pressing a button. It then goes through the same `dispatch` as everything
   * else, judged against the webhook's *current* configuration (filter, caps,
   * overlap, directory queue, prompt, agent, skip-permissions), which is both
   * the smaller change and the honest one: the button reads "run this again",
   * not "replay last Tuesday's decisions".
   *
   * Only a stored, complete payload can be retried. `storePayloads: false`
   * kept nothing, and a truncated one would not parse — or worse, would parse
   * into less than the sender said.
   */
  async retry(id: string, deliveryId: string): Promise<DeliveryOutcome> {
    const hook = this.get(id);
    const original = this.delivery(deliveryId);
    if (original.webhook_id !== hook.id) {
      throw new WebhookServiceError('No such delivery.', 'not_found', 404);
    }
    const problem = retryProblem(original);
    if (problem !== null) throw new WebhookServiceError(problem, 'conflict', 409);
    let payload: unknown;
    try {
      payload = JSON.parse(original.payload_json ?? '');
    } catch {
      // `storablePayload` caps the *pretty-printed* JSON, which can be longer
      // than the raw body that `payload_truncated` was judged against.
      throw new WebhookServiceError(
        'The stored payload is incomplete, so this delivery cannot be retried.',
        'conflict',
        409,
      );
    }
    const hints: ForgejoHeaderHints | undefined =
      hook.type === 'forgejo-actions' || hook.type === 'forgejo-issue'
        ? {
            headerEvent: original.event?.split(':')[0] ?? original.event,
            headerEventType: original.event,
          }
        : undefined;
    return this.runUnsigned(hook, original.payload_json ?? '', payload, 'retry', original.id, hints);
  }

  /** `test` and `retry`'s shared tail: record a row with auth skipped, then dispatch. */
  private async runUnsigned(
    hook: WebhookRow,
    text: string,
    payload: unknown,
    trigger: 'test' | 'retry',
    retryOf: string | null,
    hints?: ForgejoHeaderHints,
  ): Promise<DeliveryOutcome> {
    const type = hook.type as WebhookType;
    const parsed = parseEventForType(type, payload, hints);
    if (!parsed.ok) throw new WebhookServiceError(parsed.reason, 'invalid_filter');
    const facts = this.maybePromoteForgejoFirstSuccess(hook, parsed.facts);
    const row = deliveryRowFieldsOf(type, facts);

    const deliveryId = crypto.randomUUID();
    insertWebhookDelivery(this.db, {
      ...this.blankRow(hook, deliveryId),
      status: 'starting',
      trigger,
      retry_of: retryOf,
      // Null body hash, so a test or retry never collides with a real
      // delivery and two runs of the same payload both run.
      body_hash: null,
      signature_state: 'skipped',
      event: row.event,
      event_type: row.eventType,
      issue_key: row.issueKey,
      project_key: row.projectKey,
      actor: row.actor,
      payload_json: this.storablePayload(hook, payload),
      payload_bytes: Buffer.byteLength(text, 'utf8'),
      received_at: this.now(),
    });
    return this.dispatch(hook, deliveryId, facts, payload, trigger);
  }

  /** Render without running, for the editor's preview. */
  preview(
    id: string,
    opts: { payload?: string; promptTemplate?: string },
  ): { prompt: string; missing: string[]; truncated: boolean; filteredReason: string | null } {
    const hook = this.get(id);
    const type = hook.type as WebhookType;
    const text = opts.payload ?? this.lastPayloadFor(id) ?? JSON.stringify(samplePayloadForType(type));
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new WebhookServiceError('That is not valid JSON.', 'invalid_filter');
    }

    if (type === 'bamboo') {
      const parsed = parseBambooEvent(payload);
      const template =
        opts.promptTemplate ??
        resolvePromptTemplateByBuildState(
          this.promptTemplateMapFor(hook) as BambooPromptTemplateMapEntry[],
          hook.prompt_template,
          parsed.ok ? parsed.facts.buildState : null,
        );
      const rendered = renderBambooTemplate(
        template,
        bambooTemplateVariables(payload, { webhookName: hook.name, deliveryId: 'preview' }),
        { nonce: crypto.randomBytes(8).toString('hex') },
      );
      const filteredReason = !parsed.ok
        ? parsed.reason
        : (() => {
            const v = evaluateBambooFilter(this.filterFor(hook) as BambooWebhookFilter, parsed.facts);
            if (!v.matched) return v.reason;
            const r = resolvePlanRoute(
              this.routeMapFor(hook) as { planKey: string; cwd: string }[],
              hook.cwd,
              parsed.facts.planKey,
            );
            return r.matched ? null : r.reason;
          })();
      return { prompt: rendered.text, missing: rendered.missing, truncated: rendered.truncated, filteredReason };
    }

    if (type === 'forgejo-actions') {
      const parsed = parseForgejoActionsEvent(payload);
      const template =
        opts.promptTemplate ??
        resolvePromptTemplateByForgejoBuildState(
          this.promptTemplateMapFor(hook) as ForgejoActionsPromptTemplateMapEntry[],
          hook.prompt_template,
          parsed.ok ? parsed.facts.buildState : null,
        );
      const rendered = renderForgejoActionsTemplate(
        template,
        forgejoActionsTemplateVariables(payload, {
          webhookName: hook.name,
          deliveryId: 'preview',
          headerEvent: parsed.ok ? parsed.facts.event : null,
          resolvedState: parsed.ok ? parsed.facts.buildState : null,
        }),
        { nonce: crypto.randomBytes(8).toString('hex') },
      );
      const filteredReason = !parsed.ok
        ? parsed.reason
        : (() => {
            const v = evaluateForgejoActionsFilter(
              this.filterFor(hook) as ForgejoActionsWebhookFilter,
              parsed.facts,
            );
            if (!v.matched) return v.reason;
            const r = resolveForgejoRepoRoute(
              this.routeMapFor(hook) as { repo: string; cwd: string }[],
              hook.cwd,
              parsed.facts.repoFullName,
            );
            return r.matched ? null : r.reason;
          })();
      return { prompt: rendered.text, missing: rendered.missing, truncated: rendered.truncated, filteredReason };
    }

    if (type === 'forgejo-issue') {
      const parsed = parseForgejoIssueEvent(payload);
      const template =
        opts.promptTemplate ??
        resolvePromptTemplateByForgejoLabels(
          this.promptTemplateMapFor(hook) as ForgejoIssuePromptTemplateMapEntry[],
          hook.prompt_template,
          parsed.ok ? parsed.facts.labels : [],
        );
      const rendered = renderForgejoIssueTemplate(
        template,
        forgejoIssueTemplateVariables(payload, {
          webhookName: hook.name,
          deliveryId: 'preview',
          headerEvent: parsed.ok ? parsed.facts.baseEvent : null,
        }),
        { nonce: crypto.randomBytes(8).toString('hex') },
      );
      const filteredReason = !parsed.ok
        ? parsed.reason
        : (() => {
            const filter = this.filterFor(hook) as ForgejoIssueWebhookFilter;
            const activity =
              (filter.excludeActors?.length ?? 0) > 0
                ? this.issueRunActivityFor(parsed.facts.issueKey, null)
                : undefined;
            const v = evaluateForgejoIssueFilter(filter, parsed.facts, activity);
            if (!v.matched) return v.reason;
            const r = resolveForgejoRepoRoute(
              this.routeMapFor(hook) as { repo: string; cwd: string }[],
              hook.cwd,
              parsed.facts.repoFullName,
            );
            return r.matched ? null : r.reason;
          })();
      return { prompt: rendered.text, missing: rendered.missing, truncated: rendered.truncated, filteredReason };
    }

    const parsed = parseJiraEvent(payload);
    const template =
      opts.promptTemplate ??
      resolvePromptTemplate(
        this.promptTemplateMapFor(hook) as JiraPromptTemplateMapEntry[],
        hook.prompt_template,
        parsed.ok ? parsed.facts.issueType : null,
      );
    const rendered = renderJiraTemplate(
      template,
      jiraTemplateVariables(payload, {
        webhookName: hook.name,
        deliveryId: 'preview',
        agentIdentity: hook.agent_identity,
      }),
      { nonce: crypto.randomBytes(8).toString('hex') },
    );
    const filteredReason = !parsed.ok
      ? parsed.reason
      : (() => {
          const filter = this.filterFor(hook) as JiraWebhookFilter;
          const activity =
            (filter.excludeActors?.length ?? 0) > 0
              ? this.issueRunActivityFor(parsed.facts.issueKey, null)
              : undefined;
          const v = evaluateJiraFilter(filter, parsed.facts, activity);
          if (!v.matched) return v.reason;
          const r = resolveProjectRoute(
            this.routeMapFor(hook) as { projectKey: string; cwd: string }[],
            hook.cwd,
            parsed.facts.projectKey,
          );
          return r.matched ? null : r.reason;
        })();
    return {
      prompt: rendered.text,
      missing: rendered.missing,
      truncated: rendered.truncated,
      filteredReason,
    };
  }

  private lastPayloadFor(webhookId: string): string | null {
    const rows = readWebhookDeliveries(this.db, { webhookId, limit: 20 });
    return rows.find((r) => r.payload_json !== null)?.payload_json ?? null;
  }

  /**
   * PA-170: explicit "Re-detect" action from the webhook editor.
   *
   * Scans workspace repositories and past deliveries for all unmapped keys,
   * refreshes `webhook_route_cache`, and updates any filtered delivery rows for
   * this webhook whose key now has a suggestion so the history panel shows it.
   */
  async detectRoutes(id: string): Promise<WebhookRouteCacheEntry[]> {
    const hook = this.get(id);
    const type = hook.type as WebhookType;
    const explicitMap = this.routeMapFor(hook);
    const explicitKeys = new Set(
      type === 'bamboo'
        ? (explicitMap as BambooPlanMapEntry[]).map((e) => e.planKey.toUpperCase())
        : type === 'forgejo-actions' || type === 'forgejo-issue'
          ? (explicitMap as ForgejoRepoMapEntry[]).map((e) => e.repo.toUpperCase())
          : (explicitMap as JiraProjectMapEntry[]).map((e) => e.projectKey.toUpperCase()),
    );
    const filter = this.filterFor(hook);
    const filterKeys =
      type === 'bamboo'
        ? ((filter as BambooWebhookFilter).planKeys ?? [])
        : type === 'forgejo-actions'
          ? ((filter as ForgejoActionsWebhookFilter).repositories ?? [])
          : type === 'forgejo-issue'
            ? ((filter as ForgejoIssueWebhookFilter).repositories ?? [])
            : ((filter as JiraWebhookFilter).projectKeys ?? []);

    const rows = await detectAllRoutesForWebhook({
      db: this.db,
      workspaces: this.opts.workspaces,
      hook,
      explicitKeys,
      filterKeys,
      preserveDismissed: false,
      now: this.now(),
    });

    this.refreshFilteredDeliverySuggestionReasons(hook);
    return rows.map((r) => toWebhookRouteCacheEntry(r, this.opts.workspaces));
  }

  /**
   * PA-170: accept a route suggestion for `(id, routeKey)`.
   *
   * Writes an explicit `projectMap` / `planMap` entry on the webhook, stamps
   * `confirmed_at` / `confirmed_by` in `webhook_route_cache`, and records an
   * audit log entry.
   */
  async acceptRoute(
    id: string,
    routeKey: string,
    opts?: { cwd?: string; confirmedBy?: string },
  ): Promise<{ webhook: Webhook; entry: WebhookRouteCacheEntry | null }> {
    const hook = this.get(id);
    const type = hook.type as WebhookType;
    const key = routeKey.trim().toUpperCase();
    if (
      key === '' ||
      (type === 'jira' && !JIRA_PROJECT_KEY_RE.test(key)) ||
      (type === 'bamboo' && !BAMBOO_PLAN_KEY_RE.test(key)) ||
      ((type === 'forgejo-actions' || type === 'forgejo-issue') && !FORGEJO_REPO_RE.test(key))
    ) {
      throw new WebhookServiceError(`"${routeKey}" is not a valid route key.`, 'invalid_filter');
    }

    const cached = readWebhookRouteCacheEntry(this.db, hook.id, key);
    const targetCwd = opts?.cwd ?? cached?.cwd;
    if (!targetCwd) {
      throw new WebhookServiceError('No route suggestion found for that key.', 'not_found', 404);
    }

    const resolvedCwd = await this.opts.workspaces.resolveWorkspacePath(targetCwd);
    const now = this.now();
    const confirmedBy = opts?.confirmedBy ?? 'operator';
    const gitRemote = await readGitOriginUrl(resolvedCwd);

    // Update explicit projectMap / planMap on the webhook.
    const existingMap = this.routeMapFor(hook);
    const nextMap =
      type === 'bamboo'
        ? [
            ...(existingMap as BambooPlanMapEntry[]).filter(
              (e) => e.planKey.trim().toUpperCase() !== key,
            ),
            { planKey: key, cwd: resolvedCwd },
          ]
        : type === 'forgejo-actions' || type === 'forgejo-issue'
          ? [
              ...(existingMap as ForgejoRepoMapEntry[]).filter(
                (e) => e.repo.trim().toUpperCase() !== key,
              ),
              { repo: routeKey.trim().toLowerCase(), cwd: resolvedCwd },
            ]
          : [
              ...(existingMap as JiraProjectMapEntry[]).filter(
                (e) => e.projectKey.trim().toUpperCase() !== key,
              ),
              { projectKey: key, cwd: resolvedCwd },
            ];

    updateWebhook(this.db, hook.id, {
      project_map_json: JSON.stringify(nextMap),
      updated_at: now,
    });

    if (cached === null) {
      upsertWebhookRouteCacheEntry(this.db, {
        webhook_id: hook.id,
        route_key: key,
        host_id: null,
        cwd: resolvedCwd,
        source: 'git-history',
        confidence: 'unambiguous',
        evidence: 'Confirmed by operator',
        detected_at: now,
        confirmed_at: now,
        confirmed_by: confirmedBy,
        git_remote: gitRemote,
        dismissed_at: null,
      });
    } else {
      confirmWebhookRouteCacheEntry(this.db, hook.id, key, {
        cwd: resolvedCwd,
        confirmedBy,
        confirmedAt: now,
        gitRemote,
      });
    }

    const updatedCache = readWebhookRouteCacheEntry(this.db, hook.id, key);
    this.opts.logger?.info(
      {
        webhook: hook.id,
        routeKey: key,
        cwd: resolvedCwd,
        source: updatedCache?.source ?? 'manual',
        action: 'route_accepted',
      },
      'webhook route suggestion accepted',
    );

    return {
      webhook: this.toWebhook(this.get(id)),
      entry: updatedCache ? toWebhookRouteCacheEntry(updatedCache, this.opts.workspaces) : null,
    };
  }

  /**
   * PA-170: dismiss a route suggestion for `(id, routeKey)`.
   */
  dismissRoute(
    id: string,
    routeKey: string,
  ): { webhook: Webhook; entry: WebhookRouteCacheEntry } {
    const hook = this.get(id);
    const key = routeKey.trim().toUpperCase();
    const dismissed = dismissWebhookRouteCacheEntry(this.db, hook.id, key, this.now());
    if (dismissed === null) {
      throw new WebhookServiceError('No route suggestion found for that key.', 'not_found', 404);
    }

    this.opts.logger?.info(
      {
        webhook: hook.id,
        routeKey: key,
        cwd: dismissed.cwd,
        source: dismissed.source,
        action: 'route_dismissed',
      },
      'webhook route suggestion dismissed',
    );

    return {
      webhook: this.toWebhook(this.get(id)),
      entry: toWebhookRouteCacheEntry(dismissed, this.opts.workspaces),
    };
  }

  /**
   * PA-170: called in the background when a workspace folder is added or
   * removed. Prunes invalidated entries immediately and re-detects routes for
   * all webhooks.
   */
  async onWorkspacesChanged(): Promise<void> {
    if (this.stopped) return;
    validateAndPruneRouteCacheSync(this.db, this.opts.workspaces);
    for (const hook of this.list()) {
      if (this.stopped) return;
      const type = hook.type as WebhookType;
      const explicitMap = this.routeMapFor(hook);
      const explicitKeys = new Set(
        type === 'bamboo'
          ? (explicitMap as BambooPlanMapEntry[]).map((e) => e.planKey.toUpperCase())
          : type === 'forgejo-actions' || type === 'forgejo-issue'
            ? (explicitMap as ForgejoRepoMapEntry[]).map((e) => e.repo.toUpperCase())
            : (explicitMap as JiraProjectMapEntry[]).map((e) => e.projectKey.toUpperCase()),
      );
      const filter = this.filterFor(hook);
      const filterKeys =
        type === 'bamboo'
          ? ((filter as BambooWebhookFilter).planKeys ?? [])
          : type === 'forgejo-actions'
            ? ((filter as ForgejoActionsWebhookFilter).repositories ?? [])
            : type === 'forgejo-issue'
              ? ((filter as ForgejoIssueWebhookFilter).repositories ?? [])
              : ((filter as JiraWebhookFilter).projectKeys ?? []);
      try {
        await detectAllRoutesForWebhook({
          db: this.db,
          workspaces: this.opts.workspaces,
          hook,
          explicitKeys,
          filterKeys,
          preserveDismissed: true,
          now: this.now(),
        });
        this.refreshFilteredDeliverySuggestionReasons(hook);
      } catch (err) {
        this.opts.logger?.warn(
          { webhook: hook.id, err },
          'failed to refresh webhook route cache after workspace change',
        );
      }
    }
  }

  private refreshFilteredDeliverySuggestionReasons(hook: WebhookRow): void {
    const type = hook.type as WebhookType;
    const deliveries = readWebhookDeliveries(this.db, {
      webhookId: hook.id,
      limit: 50,
      includeNoise: true,
    });
    for (const d of deliveries) {
      if (d.status !== 'filtered') continue;
      const routeKey = (type === 'bamboo' ? d.issue_key : d.project_key)?.toUpperCase() ?? null;
      if (!routeKey) continue;
      const cached = readWebhookRouteCacheEntry(this.db, hook.id, routeKey);
      if (cached !== null && cached.confirmed_at === null && cached.dismissed_at === null) {
        const label = this.opts.workspaces.labelFor(cached.cwd);
        const suggestedReason = `no mapping for ${routeKey}; suggested ${label} (${cached.evidence})`;
        if (
          d.reason !== null &&
          (d.reason.includes('not in the project routing map') ||
            d.reason.includes('has no directory mapping') ||
            d.reason.startsWith(`no mapping for ${routeKey}`))
        ) {
          updateWebhookDelivery(this.db, d.id, { reason: suggestedReason });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // DTO mapping
  // -------------------------------------------------------------------------

  toWebhook(row: WebhookRow): Webhook {
    const type = row.type as WebhookType;
    const filter = this.filterFor(row);
    const routeMap = this.routeMapFor(row);
    const promptTemplateMap = this.promptTemplateMapFor(row);
    const routeCache = validateAndPruneRouteCacheSync(
      this.db,
      this.opts.workspaces,
      row.id,
    ).map((r) => toWebhookRouteCacheEntry(r, this.opts.workspaces));
    const workspaceLabel =
      routeMap.length > 0 ? 'Auto-mapped' : this.opts.workspaces.labelFor(row.cwd);
    const config: Webhook['config'] =
      type === 'bamboo'
        ? {
            type: 'bamboo',
            filter: filter as BambooWebhookFilter,
            planMap: routeMap as BambooPlanMapEntry[],
            promptTemplateMap: promptTemplateMap as BambooPromptTemplateMapEntry[],
            ...(parsePushSessionRoutingConfig(row.push_session_routing_json)
              ? { pushSessionRouting: parsePushSessionRoutingConfig(row.push_session_routing_json)! }
              : {}),
          }
        : type === 'forgejo-actions'
          ? {
              type: 'forgejo-actions',
              filter: filter as ForgejoActionsWebhookFilter,
              repoMap: routeMap as ForgejoRepoMapEntry[],
              promptTemplateMap: promptTemplateMap as ForgejoActionsPromptTemplateMapEntry[],
              ...(parsePushSessionRoutingConfig(row.push_session_routing_json)
                ? { pushSessionRouting: parsePushSessionRoutingConfig(row.push_session_routing_json)! }
                : {}),
            }
          : type === 'forgejo-issue'
            ? {
                type: 'forgejo-issue',
                filter: filter as ForgejoIssueWebhookFilter,
                repoMap: routeMap as ForgejoRepoMapEntry[],
                promptTemplateMap: promptTemplateMap as ForgejoIssuePromptTemplateMapEntry[],
              }
            : {
                type: 'jira',
                filter: filter as JiraWebhookFilter,
                projectMap: routeMap as JiraProjectMapEntry[],
                promptTemplateMap: promptTemplateMap as JiraPromptTemplateMapEntry[],
                ...(parseReviewLoopConfig(row.review_loop_json)
                  ? { reviewLoop: parseReviewLoopConfig(row.review_loop_json)! }
                  : {}),
                ...(parseEpicOrchestrationConfig(row.epic_orchestration_json)
                  ? { epicOrchestration: parseEpicOrchestrationConfig(row.epic_orchestration_json)! }
                  : {}),
              };
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      enabled: row.enabled === 1,
      type,
      deliveryPath: `/api/hooks/${row.slug}`,
      authMode: row.auth_mode as WebhookAuthMode,
      hasToken: row.auth_token_hash !== null,
      secretSetAt: row.secret_set_at,
      config,
      cwd: row.cwd,
      workspaceLabel,
      hostId: row.host_id ?? null,
      agent: row.agent,
      agentDisplayName: this.agentDisplayName(row.agent),
      worktreeMode: row.worktree_mode as 'none' | 'new-branch' | 'current-branch',
      model: row.model,
      ...(row.effort_set === 1 ? { effort: row.effort } : {}),
      skipPermissionsEnabled: row.skip_permissions === 1,
      autoSelectAgentModel: row.auto_select_agent_model === 1,
      promptTemplate: row.prompt_template,
      conversationMode: row.conversation_mode as WebhookConversationMode,
      overlapPolicy: row.overlap_policy as WebhookOverlapPolicy,
      directoryPolicy: row.directory_policy as WebhookDirectoryPolicy,
      skipQueueLabelEnabled: row.skip_queue_label_enabled === 1,
      agentIdentity: row.agent_identity,
      autoRoute: ((row.auto_route ?? 'off') as WebhookAutoRoute),
      routeCache,
      maxConcurrent: row.max_concurrent,
      storePayloads: row.store_payloads === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastDeliveryAt: row.last_delivery_at,
      lastDeliveryStatus: (row.last_delivery_status as WebhookDeliveryStatus | null) ?? null,
      lastError: row.last_error,
      deliveryCounts: this.countsFor(row.id),
    };
  }

  toDelivery(row: WebhookDeliveryRow): WebhookDelivery {
    let routeSuggestion: WebhookRouteCacheEntry | null = null;
    if (row.status === 'filtered' && row.webhook_id !== null) {
      const hook = readWebhook(this.db, row.webhook_id);
      if (hook !== null) {
        validateAndPruneRouteCacheSync(this.db, this.opts.workspaces, hook.id);
        const routeKey =
          (hook.type === 'bamboo' ? row.issue_key : row.project_key)?.toUpperCase() ?? null;
        if (routeKey !== null) {
          const cached = readWebhookRouteCacheEntry(this.db, hook.id, routeKey);
          if (cached !== null && cached.confirmed_at === null && cached.dismissed_at === null) {
            routeSuggestion = toWebhookRouteCacheEntry(cached, this.opts.workspaces);
          }
        }
      }
    }
    return {
      id: row.id,
      webhookId: row.webhook_id,
      webhookName: row.webhook_name,
      agent: row.agent,
      status: row.status as WebhookDeliveryStatus,
      trigger: row.trigger as WebhookDeliveryTrigger,
      signatureState: row.signature_state as WebhookSignatureState,
      event: row.event,
      eventType: row.event_type,
      issueKey: row.issue_key,
      projectKey: row.project_key,
      actor: row.actor,
      reason: row.reason,
      routeSuggestion,
      skipPermissionsEnabled: row.skip_permissions_enabled === 1,
      queueSkippedByLabel: row.queue_skipped_by_label === 1,
      payloadBytes: row.payload_bytes,
      payloadTruncated: row.payload_truncated === 1,
      receivedAt: row.received_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      sessionId: row.session_id,
      agentSessionId: row.agent_session_id,
      plannerChatId: row.planner_chat_id,
      cwd: row.cwd,
      error: row.error,
      queuedAt: row.queued_at,
      queueKey: row.queue_key,
      queuePosition: row.status === 'queued' ? this.queue.positionOf(row.id) : null,
      retryOf: row.retry_of ?? null,
      retryProblem: row.webhook_id === null ? 'This webhook has been deleted.' : retryProblem(row),
      remoteHostId: row.remote_host_id ?? null,
      remoteRef: row.remote_ref ?? null,
      remoteState: row.status === 'running' ? ((row.remote_state as WebhookDelivery['remoteState']) ?? null) : null,
      routedToPushingSession: row.routed_to_pushing_session === 1,
      pushWatchId: row.push_watch_id ?? null,
      pushRoutingFallbackReason: row.push_routing_fallback_reason ?? null,
    };
  }

  /**
   * PA-10: one place that turns a stored `agent` into something readable,
   * whichever value space it came from.
   *
   * A Pocket Agent falls back to its bare id when the planner workspace has
   * since been deleted, exactly as a coding agent falls back to its id when it
   * is no longer registered — an orphaned row still has to describe itself, the
   * same discipline `webhook_name` is copied for.
   */
  private agentDisplayName(agent: string): string {
    const plannerWorkspaceId = parsePocketAgentId(agent);
    if (plannerWorkspaceId !== null) {
      const workspace = this.opts.plannerWorkspaces.get(plannerWorkspaceId);
      return workspace ? `Pocket Agent · ${workspace.name}` : agent;
    }
    return this.opts.agents.get(agent)?.displayName ?? agent;
  }

  toDeliveryDetail(row: WebhookDeliveryRow): WebhookDeliveryDetail {
    return {
      ...this.toDelivery(row),
      payload: row.payload_json,
      renderedPrompt: row.rendered_prompt,
    };
  }

  toHit(row: WebhookHitLogRow): WebhookHit {
    return {
      id: row.id,
      slug: row.slug,
      webhookId: row.webhook_id,
      webhookName: row.webhook_name,
      reason: row.reason as WebhookHit['reason'],
      receivedAt: row.received_at,
    };
  }

  /**
   * One chronological feed across every webhook: real deliveries plus the
   * hits that never became one. `includeNoise: false` drops the hits
   * entirely, since every one of them is noise by the same definition
   * `NOISE_STATUSES` already uses for a delivery.
   *
   * Each side is fetched up to `limit` and then merged, rather than paged
   * together in one query — the two live in different tables with different
   * retention, and this is a UI list, not an API meant to paginate deeply.
   */
  history(opts: { limit: number; includeNoise: boolean }): { entries: WebhookHistoryEntry[] } {
    const deliveries: WebhookHistoryEntry[] = readWebhookDeliveries(this.db, {
      limit: opts.limit,
      includeNoise: opts.includeNoise,
    }).map((row) => ({ kind: 'delivery' as const, ...this.toDelivery(row) }));

    const hits: WebhookHistoryEntry[] = opts.includeNoise
      ? readWebhookHits(this.db, { limit: opts.limit }).map((row) => ({
          kind: 'hit' as const,
          ...this.toHit(row),
        }))
      : [];

    return {
      entries: [...deliveries, ...hits]
        .sort((a, b) => b.receivedAt - a.receivedAt)
        .slice(0, opts.limit),
    };
  }

  countsFor(webhookId: string): WebhookDeliveryCounts {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS n FROM webhook_deliveries
          WHERE webhook_id = ? GROUP BY status`,
      )
      .all(webhookId) as { status: string; n: number }[];
    const by = new Map(rows.map((r) => [r.status, r.n]));
    const sum = (...keys: string[]): number => keys.reduce((n, k) => n + (by.get(k) ?? 0), 0);
    return {
      total: rows.reduce((n, r) => n + r.n, 0),
      ran: sum('starting', 'running', 'succeeded', 'failed'),
      filtered: sum('filtered', 'duplicate', 'throttled', 'skipped'),
      rejected: sum('rejected', 'invalid'),
      // Its own bucket, in neither `ran` nor `filtered`: a waiter has not run
      // and was not turned away.
      queued: sum('queued'),
    };
  }

}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function accepted(
  status: WebhookDeliveryStatus,
  deliveryId: string,
  reason: string,
): DeliveryOutcome {
  // 202, not an error: the webhook did exactly what it was configured to do.
  return { status, httpStatus: 202, deliveryId, sessionId: null, reason, duplicate: false };
}

function notFound(): DeliveryOutcome {
  return {
    status: 'rejected',
    httpStatus: 404,
    deliveryId: null,
    sessionId: null,
    reason: null,
    duplicate: false,
  };
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Bound and clean an attacker-controlled slug before it is persisted. There is
 * no length cap on the `:slug` URL segment upstream, and control characters
 * would render confusingly (or worse, oddly) in a list built to be read by a
 * human — not a security boundary, just the same "don't store more than the
 * point of the row needs" discipline `storablePayload` already applies.
 */
function sanitizeSlugForLog(slug: string): string {
  // Built without a regex escape range, deliberately: a literal control-
  // character range is easy to mistype into something else entirely, and
  // this reads unambiguously as "printable ASCII only, DEL excluded".
  let out = '';
  for (const ch of slug) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out.slice(0, MAX_STORED_SLUG_LENGTH);
}

/** 32 bytes of base64url — long enough that a slug leak is not a secret leak. */
function newSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Do the same amount of work for an unknown slug as for a known one.
 *
 * Without this, an unknown slug returns before any HMAC is computed and the
 * response time answers the question the 404 refuses to.
 */
const DUMMY_KEY = crypto.randomBytes(32);
function verifyAgainstDummyKey(body: Buffer): void {
  crypto.createHmac('sha256', DUMMY_KEY).update(body).digest('hex');
}

function splitSignature(header: string): [string, string] {
  const eq = header.indexOf('=');
  if (eq < 0) return ['', ''];
  return [header.slice(0, eq).trim().toLowerCase(), header.slice(eq + 1).trim()];
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE'
  );
}

/**
 * Strip secret-shaped keys before a payload is persisted.
 *
 * Jira payloads carry custom fields, and a marketplace plugin can put anything
 * in one — including a token that then sits in our database because we stored
 * the body verbatim for debugging.
 */
/**
 * Why this delivery cannot be retried, or null if it can (PA-125). Exported so
 * the route and its tests read one rule; the browser mirrors the status half
 * through `RETRYABLE_DELIVERY_STATUSES`.
 */
export function retryProblem(
  row: Pick<WebhookDeliveryRow, 'status' | 'payload_json' | 'payload_truncated'>,
): string | null {
  if (!RETRYABLE_DELIVERY_STATUSES.includes(row.status as WebhookDeliveryStatus)) {
    return `A ${row.status} delivery cannot be retried.`;
  }
  if (row.payload_json === null) {
    return 'This delivery\'s payload was not stored (Store payloads is off), so it cannot be retried.';
  }
  if (row.payload_truncated === 1) {
    return 'This delivery\'s payload was too large to store in full, so it cannot be retried.';
  }
  return null;
}

function scrubSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return '[too deep]';
  if (Array.isArray(value)) return value.map((v) => scrubSecrets(v, depth + 1));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_ISH_KEY.test(k) ? '[scrubbed]' : scrubSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * PA-171: a readable branch base for a remote `new-branch` run, from the
 * webhook's own name and the *validated* subject key — never Jira text. The
 * target mints the final, unique name from it (PA-118's repeating-job rule).
 */
export function remoteBranchBase(hookName: string, subjectKey: string): string {
  const base = `${hookName}-${subjectKey}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base || 'webhook';
}

export {
  DEFAULT_JIRA_PROMPT_TEMPLATE,
  DEFAULT_BAMBOO_PROMPT_TEMPLATE,
  DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE,
  DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE,
};
