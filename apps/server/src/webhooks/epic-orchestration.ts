import crypto from 'node:crypto';
import type {
  EpicChildState,
  EpicChildVerdict,
  EpicOrchestrationChildLedger,
  EpicOrchestrationLedger,
  JiraEpicOrchestrationConfig,
  JiraWebhookFilter,
  ReviewLoopParticipant,
  SelectedReviewLoopReviewer,
} from '@pocketagent/protocol';
import {
  DEFAULT_EPIC_LINK_FIELD_ID,
  DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
  DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
  JIRA_ISSUE_KEY_RE,
  JIRA_PROMPT_TEMPLATE_EPIC_ORCHESTRATOR,
  JIRA_PROMPT_TEMPLATE_EPIC_REVIEW,
  JiraEpicOrchestrationConfig as JiraEpicOrchestrationConfigSchema,
  MAX_EPIC_ORCHESTRATION_CHILDREN,
  epicOrchestrationActionBudget,
  formatAgentModelLabel,
  inferModelFamily,
  isCustomClaudeProviderId,
  jiraTemplateVariables,
  renderJiraTemplate,
  sameModelFamilyWarning,
  selectEpicReviewer,
} from '@pocketagent/protocol';
import type { AgentRegistry } from '../agents/registry.js';
import type { CustomClaudeProviderStore } from '../agents/custom-providers-store.js';
import type {
  Db,
  EpicChildStateRow,
  EpicChildVerdictRow,
  EpicOrchestrationChildRow,
  EpicOrchestrationRow,
  WebhookRow,
} from '../db/index.js';
import {
  deleteEpicOrchestrationChildren,
  deletePlannerMailboxForChat,
  deleteSubagentWatchesForParent,
  incrementEpicOrchestrationActions,
  isLiveEpicOrchestrationState,
  readAgentDefaults,
  readAllPlannerMailboxForChat,
  readEpicOrchestration,
  readEpicOrchestrationChild,
  readEpicOrchestrationChildBySession,
  readEpicOrchestrationChildren,
  readEpicOrchestrationByChatId,
  readEpicOrchestrationByDeliveryId,
  readEpicOrchestrationsForIssue,
  readLastSettledEpicOrchestrationAtForIssue,
  readLiveEpicOrchestrations,
  readPlannerTimer,
  readSubagentWatchesForParent,
  readUnclaimedPlannerMailbox,
  readWebhook,
  updateEpicOrchestration,
  updateEpicOrchestrationChild,
  upsertEpicOrchestration,
  upsertEpicOrchestrationChild,
} from '../db/index.js';
import { execSafeGit } from '../git/safe-git.js';
import { treeRootOf } from '../git/worktree-paths.js';
import type { PlannerChatService } from '../planner/chats.js';
import { readPlannerQueuedPrompts } from '../planner/store.js';
import type { PlannerWorkspaceRegistry } from '../planner/workspaces.js';
import type { PushService } from '../push/index.js';
import { buildChildEnv } from '../sessions/env.js';
import type { SessionManager } from '../sessions/manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';
import type { JiraEventFacts } from './jira.js';
import {
  captureGitTreeSnapshot,
  hasImplementationApproval,
  hasJiraLabel,
  type GitTreeSnapshot,
} from './review-loop.js';

const GIT_LOG_TIMEOUT_MS = 15_000;

const FINISHED_DEP_STATES: ReadonlySet<EpicChildStateRow> = new Set([
  'in_review',
  'complete',
  'skipped_done',
]);

export interface EpicOrchestrationLedgerView extends EpicOrchestrationLedger {
  selectedReviewer: SelectedReviewLoopReviewer | null;
  configuredReviewers: Array<{
    agent: string;
    model: string | null;
    effectiveModel: string | null;
    family: string;
  }>;
}

export type StartSubagentEpicCheckResult =
  | { ok: false; error: string }
  | {
      ok: true;
      effectiveRole: 'worker' | 'reviewer';
      childKey: string | null;
      bypassSameTreeDedup: true;
      skipPermissions: boolean;
      model: string | null;
      prompt: string;
      baseline: GitTreeSnapshot | null;
      reviewerFamily: string | null;
      sameFamilyWarning: string | null;
      terminateOldReviewerId: string | null;
    };

export type SendInstructionEpicCheckResult =
  | { ok: false; error: string }
  | {
      ok: true;
      childKey: string;
      skipPermissions: boolean;
      model: string | null;
    };

export interface EpicOrchestrationPlanEntry {
  childKey: string;
  summary?: string | null;
  dependsOn?: readonly string[];
  labels?: readonly string[];
  state?: EpicChildState;
}

export interface EpicOrchestrationChildUpdate {
  childKey: string;
  state?: EpicChildState;
  lastVerdict?: EpicChildVerdict | null;
  commits?: readonly string[];
  labels?: readonly string[];
  error?: string | null;
}

export interface EpicOrchestrationServiceDeps {
  db: Db;
  sessions: SessionManager;
  workspaces: WorkspaceRegistry;
  agents: AgentRegistry;
  customClaudeProviders: CustomClaudeProviderStore;
  plannerWorkspaces: PlannerWorkspaceRegistry;
  plannerChats: PlannerChatService;
  push: PushService;
  now?: () => number;
  logger?: {
    info: (o: object, m?: string) => void;
    warn: (o: object, m?: string) => void;
  };
}

// ---------------------------------------------------------------------------
// Pure config, engagement, and branch helpers
// ---------------------------------------------------------------------------

export function parseEpicOrchestrationConfig(
  rawJson: string | null | undefined,
): JiraEpicOrchestrationConfig | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson);
    const res = JiraEpicOrchestrationConfigSchema.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

/**
 * Mint the epic worktree branch name strictly from the server-validated epic
 * key — never from Jira summary, component, or model-authored text (PA-200).
 */
export function mintEpicBranchName(epicKey: string): string {
  const key = epicKey.trim();
  if (!JIRA_ISSUE_KEY_RE.test(key)) {
    throw new Error(`Invalid Jira epic key for branch minting: "${key}"`);
  }
  return `epic/${key.toLowerCase()}`;
}

/**
 * Returns the webhook's `JiraEpicOrchestrationConfig` + `reviewEnabled` flag
 * if this Jira delivery should engage epic orchestration, or `null` if normal
 * webhook handling (including pre-approval Epic planning) must run unmodified.
 */
export function shouldEngageEpicOrchestration(
  hook: WebhookRow,
  facts: JiraEventFacts,
  payload: unknown,
  filter: JiraWebhookFilter,
): { config: JiraEpicOrchestrationConfig; reviewEnabled: boolean } | null {
  if (hook.type !== 'jira') return null;
  const cfg = parseEpicOrchestrationConfig(hook.epic_orchestration_json);
  if (!cfg || !cfg.enabled) return null;
  if (!cfg.orchestratorAgent?.trim()) return null;

  if ((facts.issueType ?? '').trim().toLowerCase() !== 'epic') return null;
  if (!hasJiraLabel(facts.labels, 'agent-ready')) return null;

  if (
    !hasImplementationApproval(facts, payload, {
      agentIdentity: hook.agent_identity,
      excludeActors: filter.excludeActors ?? [],
    })
  ) {
    return null;
  }

  const triggerLabel = cfg.reviewTriggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL;
  const reviewEnabled = hasJiraLabel(facts.labels, triggerLabel);
  return { config: cfg, reviewEnabled };
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  } catch {
    return [];
  }
}

function toChildLedger(row: EpicOrchestrationChildRow): EpicOrchestrationChildLedger {
  const labels = parseJsonStringArray(row.labels_json);
  return {
    childKey: row.child_key,
    ordinal: row.ordinal,
    summary: row.summary,
    dependsOn: parseJsonStringArray(row.depends_on_json),
    labels,
    hasAgentReady: hasJiraLabel(labels, 'agent-ready'),
    state: row.state,
    workerSessionId: row.worker_session_id,
    workerAgentSessionId: row.worker_agent_session_id,
    workerAgent: row.worker_agent,
    workerModel: row.worker_model,
    lastVerdict: row.last_verdict,
    commits: parseJsonStringArray(row.commits_json),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function detectCommitsForChild(worktreeCwd: string, childKey: string): Promise<string[]> {
  const env = buildChildEnv({ cwd: worktreeCwd });
  try {
    const res = await execSafeGit(
      ['log', '--format=%h', '--fixed-strings', '--grep', `[${childKey}]`, '-n', '20'],
      {
        cwd: worktreeCwd,
        env,
        timeout: GIT_LOG_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
    );
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '');
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Orchestrator prompt builder
// ---------------------------------------------------------------------------

export function buildEpicOrchestratorPrompt(args: {
  hook: WebhookRow;
  deliveryId: string;
  payload: unknown;
  epicConfig: JiraEpicOrchestrationConfig;
  epicKey: string;
  worktreeCwd: string;
  branchName: string;
  reviewEnabled: boolean;
  defaultWorkerAgent: string;
  defaultWorkerModel: string | null;
  defaultWorkerEffectiveModel: string | null;
  configuredReviewers: Array<{
    agent: string;
    model: string | null;
    effectiveModel: string | null;
    family: string;
  }>;
  round: number;
  maxRounds: number;
  actionsUsed: number;
  maxActions: number;
}): { text: string; truncated: boolean } {
  const nonce = crypto.randomBytes(8).toString('hex');
  const extra = {
    webhookName: args.hook.name,
    deliveryId: args.deliveryId,
    agentIdentity: args.hook.agent_identity,
  };
  const vars = jiraTemplateVariables(args.payload, extra);
  const template =
    args.epicConfig.orchestratorPromptTemplate?.trim() || JIRA_PROMPT_TEMPLATE_EPIC_ORCHESTRATOR;
  const rendered = renderJiraTemplate(template, vars, { nonce });

  const reviewTemplate =
    args.epicConfig.reviewPromptTemplate?.trim() || JIRA_PROMPT_TEMPLATE_EPIC_REVIEW;
  const renderedReviewPrompt = args.reviewEnabled
    ? renderJiraTemplate(reviewTemplate, vars, {
        nonce: crypto.randomBytes(8).toString('hex'),
      })
    : null;

  const workerLabel = formatAgentModelLabel(
    args.defaultWorkerAgent,
    args.defaultWorkerModel ?? args.defaultWorkerEffectiveModel,
  );
  const reviewerLines =
    args.configuredReviewers.length > 0
      ? args.configuredReviewers.map((r, i) => {
          const label = formatAgentModelLabel(r.agent, r.model ?? r.effectiveModel);
          return `  ${i + 1}. ${label} [family: ${r.family}]`;
        })
      : ['  (none configured)'];

  const epicLinkFieldId = args.epicConfig.epicLinkFieldId?.trim() || DEFAULT_EPIC_LINK_FIELD_ID;
  const lines = [
    '## Server-Prepared Epic Orchestration Context (Authoritative)',
    `- Epic key: \`${args.epicKey}\``,
    `- Epic worktree path: \`${args.worktreeCwd}\` (branch: \`${args.branchName}\`)`,
    `- Epic Link field id: \`${epicLinkFieldId}\` (list children with JQL \`"Epic Link" = ${args.epicKey} OR parent = ${args.epicKey}\`)`,
    `- Default worker: \`${workerLabel}\``,
    `- Epic-wide review loop (\`${args.epicConfig.reviewTriggerLabel || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL}\`): ${
      args.reviewEnabled ? `ENABLED (up to ${args.maxRounds} rounds)` : 'DISABLED (no review round after children complete)'
    }`,
    `- Reviewer priority list:\n${reviewerLines.join('\n')}`,
    `- Review rounds: \`${args.round} / ${args.maxRounds}\` (server-enforced cap)`,
    `- Subagent action budget: \`${args.actionsUsed} / ${args.maxActions}\` (scales to \`children × (maxRounds + 1) × 2\` once children are registered via \`update_epic_ledger\`)`,
  ];

  if (renderedReviewPrompt) {
    lines.push(
      '',
      '### Reference Epic Review Prompt (for reviewer rounds)',
      'When starting the epic reviewer subagent, include the following review instructions (plus each child’s key/commits/acceptance criteria and any same-model-family opening warning if required):',
      '```',
      renderedReviewPrompt.text,
      '```',
    );
  }

  return {
    text: `${rendered.text}\n\n${lines.join('\n')}`,
    truncated: rendered.truncated || (renderedReviewPrompt?.truncated ?? false),
  };
}

// ---------------------------------------------------------------------------
// EpicOrchestrationService
// ---------------------------------------------------------------------------

export class EpicOrchestrationService {
  private readonly db: Db;
  private deliverySettler:
    | ((deliveryId: string, webhookId: string, status: 'succeeded' | 'failed', error: string | null) => void)
    | null = null;
  private isSessionResuming: (sessionId: string) => boolean = () => false;
  private readonly maxRoundsHitChats = new Set<string>();

  constructor(private readonly deps: EpicOrchestrationServiceDeps) {
    this.db = deps.db;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  setDeliverySettler(
    fn: (deliveryId: string, webhookId: string, status: 'succeeded' | 'failed', error: string | null) => void,
  ): void {
    this.deliverySettler = fn;
  }

  setSessionResumingChecker(fn: (sessionId: string) => boolean): void {
    this.isSessionResuming = fn;
  }

  /** True if `chatId` owns a row in `epic_orchestrations`. */
  isOrchestratorChat(chatId: string): boolean {
    return readEpicOrchestrationByChatId(this.db, chatId) !== null;
  }

  /** True if `deliveryId` is owned by an epic orchestration row. */
  isEpicOrchestrationDelivery(deliveryId: string): boolean {
    return readEpicOrchestrationByDeliveryId(this.db, deliveryId) !== null;
  }

  private isSessionActive(sessionId: string | null): boolean {
    if (!sessionId) return false;
    if (this.isSessionResuming(sessionId)) return true;
    const info = this.deps.sessions.find(sessionId);
    return info !== null && (info.busy || info.status === 'starting');
  }

  /**
   * True if `epic` is currently live (PA-200 echo rule & overlap):
   * - non-terminal ledger state, OR
   * - orchestrator chat busy / active watches / non-empty mailbox, OR
   * - reviewer session or any child worker session active/resuming.
   */
  isOrchestrationLive(epic: EpicOrchestrationRow): boolean {
    if (isLiveEpicOrchestrationState(epic.state)) return true;
    const chatId = epic.orchestrator_chat_id;
    if (this.deps.plannerChats.isBusy(chatId)) return true;
    if (readSubagentWatchesForParent(this.db, chatId).length > 0) return true;
    if (readAllPlannerMailboxForChat(this.db, chatId).length > 0) return true;
    if (this.isSessionActive(epic.reviewer_session_id)) return true;
    const children = readEpicOrchestrationChildren(this.db, epic.id);
    for (const child of children) {
      if (this.isSessionActive(child.worker_session_id)) return true;
    }
    return false;
  }

  /**
   * PA-197 / PA-200: whether any live epic orchestration covers `issueKey`
   * (either as the epic itself OR as any of its registered children).
   */
  hasLiveOrchestrationForIssue(issueKey: string): boolean {
    return readEpicOrchestrationsForIssue(this.db, issueKey).some((e) =>
      this.isOrchestrationLive(e),
    );
  }

  /** Overlap check scoped to one webhook and issue key (epic or child). */
  hasLiveOrchestrationForWebhookIssue(webhookId: string, issueKey: string): boolean {
    return readEpicOrchestrationsForIssue(this.db, issueKey).some(
      (e) => e.webhook_id === webhookId && this.isOrchestrationLive(e),
    );
  }

  /** True when `deliveryId` belongs to a live epic orchestration. */
  isDeliveryLive(deliveryId: string): boolean {
    const epic = readEpicOrchestrationByDeliveryId(this.db, deliveryId);
    return epic !== null && this.isOrchestrationLive(epic);
  }

  /** PA-197 / PA-200: most recent finish time across epics covering `issueKey` (epic or child). */
  lastSettledAtForIssue(issueKey: string): number | null {
    return readLastSettledEpicOrchestrationAtForIssue(this.db, issueKey);
  }

  /** PA-199: delivery IDs owned by currently live epic orchestrations that must survive boot cleanup. */
  liveDeliveryIdsForBoot(): string[] {
    const ids: string[] = [];
    for (const epic of readLiveEpicOrchestrations(this.db)) {
      if (epic.delivery_id) ids.push(epic.delivery_id);
    }
    return ids;
  }

  resolveEffectiveCodingModel(agentId: string, explicitModel: string | null | undefined): string | null {
    const trimmed = explicitModel?.trim();
    if (trimmed) return trimmed;
    if (isCustomClaudeProviderId(agentId)) {
      const provider = this.deps.customClaudeProviders.list().find((p) => p.id === agentId);
      if (provider) {
        return provider.defaultModel ?? provider.models[0] ?? null;
      }
    }
    const defaults = readAgentDefaults(this.db, agentId);
    if (defaults?.model) return defaults.model;
    const adapter = this.deps.agents.get(agentId);
    return adapter?.staticModels?.[0]?.value ?? null;
  }

  resolveConfiguredReviewers(cfg: JiraEpicOrchestrationConfig): Array<{
    agent: string;
    model: string | null;
    effectiveModel: string | null;
    family: string;
  }> {
    return cfg.reviewers.map((entry) => {
      const model = entry.model?.trim() || null;
      const effectiveModel = this.resolveEffectiveCodingModel(entry.agent, model);
      return {
        agent: entry.agent,
        model,
        effectiveModel,
        family: inferModelFamily(entry.agent, effectiveModel),
      };
    });
  }

  private participatingWorkers(
    epic: EpicOrchestrationRow,
    children: readonly EpicOrchestrationChildRow[],
  ): ReviewLoopParticipant[] {
    const workers: ReviewLoopParticipant[] = [];
    const seen = new Set<string>();
    for (const child of children) {
      if (!child.worker_agent) continue;
      const eff = this.resolveEffectiveCodingModel(child.worker_agent, child.worker_model);
      const key = `${child.worker_agent}::${child.worker_model ?? ''}::${eff ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      workers.push({
        agent: child.worker_agent,
        model: child.worker_model,
        effectiveModel: eff,
      });
    }
    if (workers.length === 0) {
      const eff = this.resolveEffectiveCodingModel(
        epic.default_worker_agent,
        epic.default_worker_model,
      );
      workers.push({
        agent: epic.default_worker_agent,
        model: epic.default_worker_model,
        effectiveModel: eff,
      });
    }
    return workers;
  }

  /** Create or reset an `epic_orchestrations` row for `(hook, epicKey)`. */
  openOrResetOrchestration(args: {
    hook: WebhookRow;
    epicConfig: JiraEpicOrchestrationConfig;
    epicKey: string;
    orchestratorChatId: string;
    worktreeCwd: string;
    branchName: string;
    reviewEnabled: boolean;
    defaultWorkerAgent: string;
    defaultWorkerModel: string | null;
    deliveryId: string;
  }): EpicOrchestrationRow {
    const now = this.now();
    const existing = readEpicOrchestration(this.db, args.hook.id, args.epicKey);
    const maxRounds = args.epicConfig.maxRounds || DEFAULT_REVIEW_LOOP_MAX_ROUNDS;
    // Initial budget for 1 child until `update_epic_ledger` registers the epic's child list.
    const initialMaxActions = epicOrchestrationActionBudget(1, maxRounds);
    const workersSkipPermissions =
      args.hook.skip_permissions === 1 && args.epicConfig.workersInheritSkipPermissions === true
        ? 1
        : 0;

    this.maxRoundsHitChats.delete(args.orchestratorChatId);
    if (existing?.orchestrator_chat_id) {
      this.maxRoundsHitChats.delete(existing.orchestrator_chat_id);
    }

    const row = upsertEpicOrchestration(this.db, {
      id: existing?.id ?? crypto.randomUUID(),
      webhook_id: args.hook.id,
      epic_key: args.epicKey,
      orchestrator_chat_id: args.orchestratorChatId,
      worktree_cwd: args.worktreeCwd,
      branch_name: args.branchName,
      review_enabled: args.reviewEnabled ? 1 : 0,
      epic_link_field_id: args.epicConfig.epicLinkFieldId?.trim() || DEFAULT_EPIC_LINK_FIELD_ID,
      default_worker_agent: args.defaultWorkerAgent,
      default_worker_model: args.defaultWorkerModel,
      reviewer_session_id: null,
      reviewer_agent: null,
      reviewer_model: null,
      round: 0,
      max_rounds: maxRounds,
      actions_used: 0,
      max_actions: initialMaxActions,
      state: 'planning',
      active_child_key: null,
      last_reviewer_family: null,
      workers_skip_permissions: workersSkipPermissions,
      reviewer_baseline_head: null,
      reviewer_baseline_status: null,
      delivery_id: args.deliveryId,
      error: null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
      finished_at: null,
    });

    // Clear stale child rows from any prior completed/failed run of this epic so
    // the fresh run starts from Jira's current child list.
    deleteEpicOrchestrationChildren(this.db, row.id);
    return row;
  }

  /** Read-only ledger snapshot for `get_epic_ledger`. */
  getLedgerForChat(chatId: string): EpicOrchestrationLedgerView | null {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return null;
    return this.buildLedgerView(epic);
  }

  private buildLedgerView(epic: EpicOrchestrationRow): EpicOrchestrationLedgerView {
    const hook = readWebhook(this.db, epic.webhook_id);
    const cfg = hook ? parseEpicOrchestrationConfig(hook.epic_orchestration_json) : null;
    const childRows = readEpicOrchestrationChildren(this.db, epic.id);

    let configuredReviewers: EpicOrchestrationLedgerView['configuredReviewers'] = [];
    let selectedReviewer: SelectedReviewLoopReviewer | null = null;
    if (cfg && cfg.reviewers.length > 0) {
      configuredReviewers = this.resolveConfiguredReviewers(cfg);
      const workers = this.participatingWorkers(epic, childRows);
      selectedReviewer = selectEpicReviewer(workers, configuredReviewers);
    }

    return {
      id: epic.id,
      webhookId: epic.webhook_id,
      epicKey: epic.epic_key,
      orchestratorChatId: epic.orchestrator_chat_id,
      worktreeCwd: epic.worktree_cwd,
      branchName: epic.branch_name,
      reviewEnabled: epic.review_enabled === 1,
      epicLinkFieldId: epic.epic_link_field_id,
      defaultWorkerAgent: epic.default_worker_agent,
      defaultWorkerModel: epic.default_worker_model,
      reviewerSessionId: epic.reviewer_session_id,
      reviewerAgent: epic.reviewer_agent,
      reviewerModel: epic.reviewer_model,
      round: epic.round,
      maxRounds: epic.max_rounds,
      remainingRounds: Math.max(0, epic.max_rounds - epic.round),
      actionsUsed: epic.actions_used,
      maxActions: epic.max_actions,
      state: epic.state,
      activeChildKey: epic.active_child_key,
      lastReviewerFamily: epic.last_reviewer_family,
      workersSkipPermissions: epic.workers_skip_permissions === 1,
      error: epic.error,
      children: childRows.map(toChildLedger),
      createdAt: epic.created_at,
      updatedAt: epic.updated_at,
      finishedAt: epic.finished_at,
      selectedReviewer,
      configuredReviewers,
    };
  }

  /**
   * Server-validated ledger update invoked by the orchestrator's
   * `update_epic_ledger` tool:
   * - `setPlan`: registers the dependency-ordered child list, enforces valid
   *   Jira keys, automatically flags any child carrying `agent-ready` as
   *   `skipped_agent_ready`, and scales `max_actions` to
   *   `children × (maxRounds + 1) × 2`.
   * - `childUpdates`: updates per-child state, last verdict, commits, labels,
   *   or error.
   */
  updateLedgerFromTool(
    chatId: string,
    input: {
      setPlan?: readonly EpicOrchestrationPlanEntry[];
      childUpdates?: readonly EpicOrchestrationChildUpdate[];
    },
  ): { ok: true; ledger: EpicOrchestrationLedgerView } | { ok: false; error: string } {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) {
      return { ok: false, error: 'This chat is not orchestrating an epic.' };
    }
    if (epic.state === 'reviewer_modified_tree') {
      return {
        ok: false,
        error:
          'Refusing: epic orchestration stopped because the reviewer modified the working tree.',
      };
    }

    const now = this.now();

    if (input.setPlan !== undefined) {
      if (input.setPlan.length > MAX_EPIC_ORCHESTRATION_CHILDREN) {
        return {
          ok: false,
          error: `Too many child tickets (${input.setPlan.length}); maximum supported is ${MAX_EPIC_ORCHESTRATION_CHILDREN}.`,
        };
      }

      const seen = new Set<string>();
      for (const entry of input.setPlan) {
        const key = entry.childKey.trim().toUpperCase();
        if (!JIRA_ISSUE_KEY_RE.test(key)) {
          return { ok: false, error: `"${entry.childKey}" is not a valid Jira issue key.` };
        }
        if (key === epic.epic_key.toUpperCase()) {
          return {
            ok: false,
            error: `Child list cannot contain the epic key itself (${epic.epic_key}).`,
          };
        }
        if (seen.has(key)) {
          return { ok: false, error: `Duplicate child key "${key}" in epic plan.` };
        }
        seen.add(key);
      }

      const existingMap = new Map(
        readEpicOrchestrationChildren(this.db, epic.id).map((c) => [c.child_key, c]),
      );

      for (let i = 0; i < input.setPlan.length; i++) {
        const entry = input.setPlan[i]!;
        const childKey = entry.childKey.trim().toUpperCase();
        const prev = existingMap.get(childKey);
        const labels = (entry.labels ?? []).map((l) => l.trim()).filter((l) => l !== '');
        const dependsOn = (entry.dependsOn ?? [])
          .map((d) => d.trim().toUpperCase())
          .filter((d) => JIRA_ISSUE_KEY_RE.test(d) && d !== childKey);
        const hasAgentReady = hasJiraLabel(labels, 'agent-ready');

        // Server-enforced: any child carrying `agent-ready` is forced to
        // `skipped_agent_ready` regardless of what the LLM asked for.
        let state: EpicChildStateRow;
        if (hasAgentReady) {
          state = 'skipped_agent_ready';
        } else if (entry.state) {
          state = entry.state;
        } else if (prev) {
          state = prev.state;
        } else {
          state = 'pending';
        }

        upsertEpicOrchestrationChild(this.db, {
          id: prev?.id ?? crypto.randomUUID(),
          orchestration_id: epic.id,
          child_key: childKey,
          ordinal: i,
          summary: entry.summary?.trim() || prev?.summary || null,
          depends_on_json: JSON.stringify(dependsOn),
          labels_json: JSON.stringify(labels),
          state,
          worker_session_id: prev?.worker_session_id ?? null,
          worker_agent_session_id: prev?.worker_agent_session_id ?? null,
          worker_agent: prev?.worker_agent ?? null,
          worker_model: prev?.worker_model ?? null,
          last_verdict: prev?.last_verdict ?? null,
          commits_json: prev?.commits_json ?? '[]',
          error: hasAgentReady
            ? 'Skipped: child carries agent-ready label (would race with webhook-driven agent).'
            : (prev?.error ?? null),
          created_at: prev?.created_at ?? now,
          updated_at: now,
        });
      }

      const allChildren = readEpicOrchestrationChildren(this.db, epic.id);
      const dispatchableCount = allChildren.filter(
        (c) => c.state !== 'skipped_done' && c.state !== 'skipped_agent_ready',
      ).length;
      const nextMaxActions = epicOrchestrationActionBudget(
        Math.max(1, dispatchableCount),
        epic.max_rounds,
      );
      updateEpicOrchestration(this.db, epic.id, {
        max_actions: nextMaxActions,
        ...(epic.state === 'planning' ? { state: 'running' } : {}),
        updated_at: now,
      });
    }

    if (input.childUpdates !== undefined) {
      for (const upd of input.childUpdates) {
        const childKey = upd.childKey.trim().toUpperCase();
        if (!JIRA_ISSUE_KEY_RE.test(childKey)) {
          return { ok: false, error: `"${upd.childKey}" is not a valid Jira issue key.` };
        }
        const existing = readEpicOrchestrationChild(this.db, epic.id, childKey);
        if (!existing) {
          return {
            ok: false,
            error: `Child "${childKey}" is not in the epic ledger. Register children via setPlan first.`,
          };
        }

        const mergedLabels =
          upd.labels !== undefined
            ? upd.labels.map((l) => l.trim()).filter((l) => l !== '')
            : parseJsonStringArray(existing.labels_json);
        const hasAgentReady = hasJiraLabel(mergedLabels, 'agent-ready');

        const existingCommits = parseJsonStringArray(existing.commits_json);
        const mergedCommits =
          upd.commits !== undefined
            ? [...new Set([...existingCommits, ...upd.commits.map((c) => c.trim()).filter(Boolean)])]
            : existingCommits;

        const nextState: EpicChildStateRow = hasAgentReady
          ? 'skipped_agent_ready'
          : (upd.state ?? existing.state);
        const nextVerdict: EpicChildVerdictRow | null =
          upd.lastVerdict !== undefined ? upd.lastVerdict : existing.last_verdict;

        updateEpicOrchestrationChild(this.db, epic.id, childKey, {
          labels_json: JSON.stringify(mergedLabels),
          commits_json: JSON.stringify(mergedCommits),
          state: nextState,
          last_verdict: nextVerdict,
          ...(upd.error !== undefined ? { error: upd.error } : {}),
          updated_at: now,
        });
      }
    }

    const refreshed = readEpicOrchestrationByChatId(this.db, chatId)!;
    return { ok: true, ledger: this.buildLedgerView(refreshed) };
  }

  /**
   * Check whether `chatId`'s epic orchestration action budget
   * (`children × (maxRounds + 1) × 2`) or stopped state forbids another
   * subagent action. Returns `null` if `chatId` is NOT an epic orchestration
   * chat.
   */
  checkActionBudgetForChat(chatId: string): { exhausted: boolean; reason?: string } | null {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return null;
    if (epic.state === 'reviewer_modified_tree') {
      return {
        exhausted: true,
        reason: 'Epic orchestration stopped because the reviewer modified the working tree.',
      };
    }
    if (epic.actions_used >= epic.max_actions) {
      return {
        exhausted: true,
        reason: `Epic orchestration subagent action budget exhausted (${epic.actions_used}/${epic.max_actions} actions used).`,
      };
    }
    return { exhausted: false };
  }

  /** Increment durable `actions_used` on the chat's epic orchestration, if any. */
  recordActionForChat(chatId: string): boolean {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return false;
    incrementEpicOrchestrationActions(this.db, epic.id, this.now());
    return true;
  }

  private effectiveWorkersSkipPermissions(epic: EpicOrchestrationRow): boolean {
    if (epic.workers_skip_permissions !== 1) return false;
    const hook = readWebhook(this.db, epic.webhook_id);
    if (!hook || hook.skip_permissions !== 1) return false;
    const cfg = parseEpicOrchestrationConfig(hook.epic_orchestration_json);
    return cfg?.workersInheritSkipPermissions === true;
  }

  /**
   * Server-side enforcement before `start_subagent_session` spawns a coding
   * subagent inside an epic orchestration chat:
   * - Refuses if halted (`reviewer_modified_tree`) or past `max_actions`.
   * - Requires explicit `role` (`'worker'` with `childKey`, or `'reviewer'`).
   * - For workers:
   *   - Must run in the epic worktree (`epic.worktree_cwd`).
   *   - Child must be registered in `epic_orchestration_children` via `update_epic_ledger`.
   *   - **Refuses any child carrying `agent-ready`** (`skipped_agent_ready` or label).
   *   - Refuses `skipped_done` children or children that already have a reusable worker session.
   *   - Enforces `dependsOn` dependency ordering.
   * - For reviewers:
   *   - Refuses if epic does not have `review_enabled === 1` (`ai-review`).
   *   - Enforces `round < max_rounds` strictly on the server.
   *   - Captures `HEAD` + `git status --porcelain --untracked-files=all` baseline.
   *   - Enforces cross-family selection / same-model-family opening warning.
   */
  async beforeStartCodingSubagent(
    chatId: string,
    args: {
      role?: 'worker' | 'reviewer' | undefined;
      childKey?: string | undefined;
      cwd: string;
      agent: string;
      model?: string | null | undefined;
      prompt: string;
    },
  ): Promise<StartSubagentEpicCheckResult | null> {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return null;

    if (epic.state === 'reviewer_modified_tree') {
      return {
        ok: false,
        error:
          'Refusing: epic orchestration stopped because the reviewer modified the working tree. A human must inspect the worktree before restarting.',
      };
    }
    if (epic.actions_used >= epic.max_actions) {
      return {
        ok: false,
        error: `Refusing: epic orchestration action budget exhausted (${epic.actions_used}/${epic.max_actions} subagent actions used).`,
      };
    }

    let effectiveRole: 'worker' | 'reviewer';
    if (args.role === 'reviewer') {
      effectiveRole = 'reviewer';
    } else if (args.role === 'worker' || (args.childKey && args.childKey.trim() !== '')) {
      effectiveRole = 'worker';
    } else {
      return {
        ok: false,
        error:
          'Refusing: in an epic orchestration chat, start_subagent_session requires role: "worker" with childKey (e.g. "PA-201"), or role: "reviewer".',
      };
    }

    if (treeRootOf(args.cwd) !== treeRootOf(epic.worktree_cwd)) {
      return {
        ok: false,
        error: `Refusing: epic subagents must run in the epic worktree "${epic.worktree_cwd}", not "${args.cwd}".`,
      };
    }

    const skipPermissions = this.effectiveWorkersSkipPermissions(epic);

    if (effectiveRole === 'worker') {
      const childKey = (args.childKey ?? '').trim().toUpperCase();
      if (!childKey || !JIRA_ISSUE_KEY_RE.test(childKey)) {
        return {
          ok: false,
          error:
            'Refusing: worker subagents in an epic orchestration chat must specify a valid Jira childKey (e.g. "PA-201").',
        };
      }
      if (childKey === epic.epic_key.toUpperCase()) {
        return {
          ok: false,
          error: `Refusing: childKey cannot be the epic key itself (${epic.epic_key}).`,
        };
      }

      const child = readEpicOrchestrationChild(this.db, epic.id, childKey);
      if (!child) {
        return {
          ok: false,
          error:
            `Refusing: child "${childKey}" is not registered in the epic ledger yet. ` +
            'Call update_epic_ledger with setPlan (including labels and dependsOn) before dispatching workers.',
        };
      }

      const childLabels = parseJsonStringArray(child.labels_json);
      if (child.state === 'skipped_agent_ready' || hasJiraLabel(childLabels, 'agent-ready')) {
        return {
          ok: false,
          error:
            `Refusing: child ${childKey} carries the "agent-ready" label and must NOT be dispatched in epic orchestration mode ` +
            '(otherwise a webhook-driven agent and a worker would run on the same child). Report why on the child and epic instead.',
        };
      }

      if (child.state === 'skipped_done') {
        return {
          ok: false,
          error: `Refusing: child ${childKey} is already Done (skipped_done) and should not be dispatched.`,
        };
      }

      if (child.worker_session_id) {
        const workerInfo = this.deps.sessions.find(child.worker_session_id);
        const canReuse =
          workerInfo !== null &&
          (workerInfo.status === 'running' ||
            workerInfo.status === 'starting' ||
            workerInfo.agentSessionId !== null);
        if (canReuse) {
          return {
            ok: false,
            error:
              `Refusing: child ${childKey} already has worker session "${child.worker_session_id}". ` +
              'Use send_instruction to continue that child’s existing worker session instead of starting a new one.',
          };
        }
      }

      // Enforce dependency ordering: every dependency in the epic must be finished.
      const dependsOn = parseJsonStringArray(child.depends_on_json);
      if (dependsOn.length > 0) {
        const allChildren = new Map(
          readEpicOrchestrationChildren(this.db, epic.id).map((c) => [c.child_key, c]),
        );
        for (const depKey of dependsOn) {
          const dep = allChildren.get(depKey);
          if (dep && !FINISHED_DEP_STATES.has(dep.state)) {
            return {
              ok: false,
              error:
                `Refusing: child ${childKey} is blocked by ${depKey} (current state: "${dep.state}"). ` +
                'Deliver dependencies first; if a dependency failed or is blocked, leave dependent children waiting and continue with independent ones.',
            };
          }
        }
      }

      const model =
        args.model?.trim() ||
        (args.agent === epic.default_worker_agent ? epic.default_worker_model : null) ||
        null;

      return {
        ok: true,
        effectiveRole: 'worker',
        childKey,
        bypassSameTreeDedup: true,
        skipPermissions,
        model,
        prompt: args.prompt,
        baseline: null,
        reviewerFamily: null,
        sameFamilyWarning: null,
        terminateOldReviewerId: null,
      };
    }

    // ---- Reviewer path: enforce review_enabled, maxRounds, git baseline ----
    if (epic.review_enabled !== 1) {
      return {
        ok: false,
        error:
          `Refusing: epic ${epic.epic_key} does not have epic-wide review enabled (no ai-review label). ` +
          'Post the epic summary, transition the epic to In Review, and remove the agent-ready label.',
      };
    }

    if (epic.round >= epic.max_rounds) {
      this.maxRoundsHitChats.add(chatId);
      return {
        ok: false,
        error:
          `Refusing: epic ${epic.epic_key} has already reached its maximum of ${epic.max_rounds} review round(s) ` +
          `(${epic.round}/${epic.max_rounds}). Post the final epic summary with any open items, transition ${epic.epic_key} to In Review, and remove the agent-ready label.`,
      };
    }

    const baseline = await captureGitTreeSnapshot(epic.worktree_cwd);

    const reviewerModel = args.model?.trim() || null;
    const reviewerEffModel = this.resolveEffectiveCodingModel(args.agent, reviewerModel);
    const reviewerFamily = inferModelFamily(args.agent, reviewerEffModel);

    const children = readEpicOrchestrationChildren(this.db, epic.id);
    const workers = this.participatingWorkers(epic, children);
    const matchingWorkers = workers.filter((w) => {
      const wf = inferModelFamily(w.agent, w.effectiveModel ?? w.model ?? null);
      return wf === reviewerFamily || (wf === 'unknown' && reviewerFamily === 'unknown');
    });
    const sameFamily = matchingWorkers.length > 0;

    let sameFamilyWarn: string | null = null;
    let prompt = args.prompt;
    if (sameFamily) {
      const reviewerLabel = formatAgentModelLabel(args.agent, reviewerModel ?? reviewerEffModel);
      const workerLabels = [
        ...new Set(
          matchingWorkers.map((w) =>
            formatAgentModelLabel(w.agent, w.model ?? w.effectiveModel ?? null),
          ),
        ),
      ].join(', ');
      sameFamilyWarn = sameModelFamilyWarning(reviewerLabel, workerLabels);
      if (!prompt.includes(sameFamilyWarn)) {
        prompt = `IMPORTANT: This is a same-model-family review. You MUST open your review with this exact line:\n${sameFamilyWarn}\n\n${prompt}`;
      }
    }

    let terminateOldReviewerId: string | null = null;
    if (epic.reviewer_session_id) {
      const oldInfo = this.deps.sessions.find(epic.reviewer_session_id);
      if (oldInfo && !oldInfo.busy && oldInfo.status === 'running') {
        terminateOldReviewerId = epic.reviewer_session_id;
      }
    }

    return {
      ok: true,
      effectiveRole: 'reviewer',
      childKey: null,
      bypassSameTreeDedup: true,
      skipPermissions,
      model: reviewerModel,
      prompt,
      baseline,
      reviewerFamily,
      sameFamilyWarning: sameFamilyWarn,
      terminateOldReviewerId,
    };
  }

  /** Record a newly spawned worker or reviewer in the epic ledger. */
  afterStartCodingSubagent(
    chatId: string,
    args: {
      effectiveRole: 'worker' | 'reviewer';
      childKey: string | null;
      sessionId: string;
      agentSessionId: string | null;
      agent: string;
      model: string | null;
      baseline: GitTreeSnapshot | null;
      reviewerFamily: string | null;
    },
  ): void {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return;
    const now = this.now();

    if (args.effectiveRole === 'worker' && args.childKey) {
      updateEpicOrchestrationChild(this.db, epic.id, args.childKey, {
        worker_session_id: args.sessionId,
        worker_agent_session_id: args.agentSessionId,
        worker_agent: args.agent,
        worker_model: args.model,
        state: 'awaiting_worker',
        error: null,
        updated_at: now,
      });
      updateEpicOrchestration(this.db, epic.id, {
        state: 'awaiting_worker',
        active_child_key: args.childKey,
        updated_at: now,
      });
    } else if (args.effectiveRole === 'reviewer') {
      updateEpicOrchestration(this.db, epic.id, {
        round: epic.round + 1,
        reviewer_session_id: args.sessionId,
        reviewer_agent: args.agent,
        reviewer_model: args.model,
        last_reviewer_family: args.reviewerFamily,
        state: 'awaiting_reviewer',
        active_child_key: null,
        reviewer_baseline_head: args.baseline?.head ?? null,
        reviewer_baseline_status: args.baseline?.status ?? null,
        updated_at: now,
      });
    }
  }

  /** Server-side enforcement before `send_instruction` runs inside an epic orchestration chat. */
  beforeSendInstruction(
    chatId: string,
    sessionId: string,
  ): SendInstructionEpicCheckResult | null {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return null;

    if (epic.state === 'reviewer_modified_tree') {
      return {
        ok: false,
        error:
          'Refusing: epic orchestration stopped because the reviewer modified the working tree. A human must inspect the worktree before restarting.',
      };
    }
    if (epic.actions_used >= epic.max_actions) {
      return {
        ok: false,
        error: `Refusing: epic orchestration action budget exhausted (${epic.actions_used}/${epic.max_actions} subagent actions used).`,
      };
    }
    if (epic.reviewer_session_id === sessionId) {
      return {
        ok: false,
        error:
          'Refusing: do not use send_instruction on a reviewer session. Start a new review round with start_subagent_session (role: "reviewer") so round limits and read-only tree verification are enforced.',
      };
    }

    const child = readEpicOrchestrationChildBySession(this.db, epic.id, sessionId);
    if (!child) {
      return {
        ok: false,
        error: `Refusing: session "${sessionId}" is not a registered child worker in epic ${epic.epic_key}.`,
      };
    }
    const labels = parseJsonStringArray(child.labels_json);
    if (child.state === 'skipped_agent_ready' || hasJiraLabel(labels, 'agent-ready')) {
      return {
        ok: false,
        error: `Refusing: child ${child.child_key} carries the "agent-ready" label and must not be driven by epic orchestration.`,
      };
    }

    // Rework dependency ordering: if a dependency is still awaiting rework, finish it first.
    const dependsOn = parseJsonStringArray(child.depends_on_json);
    if (dependsOn.length > 0) {
      const allChildren = new Map(
        readEpicOrchestrationChildren(this.db, epic.id).map((c) => [c.child_key, c]),
      );
      for (const depKey of dependsOn) {
        const dep = allChildren.get(depKey);
        if (dep && !FINISHED_DEP_STATES.has(dep.state)) {
          return {
            ok: false,
            error:
              `Refusing: child ${child.child_key} depends on ${depKey} (current state: "${dep.state}"). ` +
              'Finish dependency rework first before sending instructions to dependent children.',
          };
        }
      }
    }

    return {
      ok: true,
      childKey: child.child_key,
      skipPermissions: this.effectiveWorkersSkipPermissions(epic),
      model: child.worker_model,
    };
  }

  /** Record a `send_instruction` call into a child worker session (live or resumed). */
  afterSendInstruction(
    chatId: string,
    childKey: string,
    sessionId: string,
    agentSessionId: string | null,
  ): void {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return;
    const child = readEpicOrchestrationChild(this.db, epic.id, childKey);
    if (!child) return;
    const now = this.now();
    updateEpicOrchestrationChild(this.db, epic.id, childKey, {
      worker_session_id: sessionId,
      worker_agent_session_id: agentSessionId ?? child.worker_agent_session_id,
      state: 'awaiting_worker',
      error: null,
      updated_at: now,
    });
    updateEpicOrchestration(this.db, epic.id, {
      state: 'awaiting_worker',
      active_child_key: childKey,
      updated_at: now,
    });
  }

  /**
   * Pre-delivery hook called by `SubagentSupervisor` before delivering a coding
   * subagent's completion into the epic orchestrator's mailbox.
   */
  async onBeforeDeliverCodingSubagent(
    parentChatId: string,
    sessionId: string,
    outcome: { status: string; summary: string },
  ): Promise<{ allowDelivery: boolean; summary?: string }> {
    const epic = readEpicOrchestrationByChatId(this.db, parentChatId);
    if (!epic) return { allowDelivery: true };

    if (epic.state === 'reviewer_modified_tree') {
      return { allowDelivery: false };
    }

    const now = this.now();
    const sessionInfo = this.deps.sessions.find(sessionId);

    // Reviewer completed
    if (epic.reviewer_session_id === sessionId || epic.state === 'awaiting_reviewer') {
      const hasBaseline =
        epic.reviewer_baseline_head !== null || epic.reviewer_baseline_status !== null;
      if (hasBaseline) {
        const after = await captureGitTreeSnapshot(epic.worktree_cwd);
        const headChanged = after === null || after.head !== epic.reviewer_baseline_head;
        const statusChanged = after === null || after.status !== epic.reviewer_baseline_status;
        if (headChanged || statusChanged) {
          const details: string[] = [];
          if (after === null) {
            details.push('worktree is no longer a readable git repository');
          } else {
            if (headChanged) {
              details.push(
                `HEAD changed (${epic.reviewer_baseline_head?.slice(0, 12)} → ${after.head.slice(0, 12)})`,
              );
            }
            if (statusChanged) {
              details.push('git status --porcelain changed');
            }
          }
          const reason = `Epic reviewer modified the working tree (${details.join('; ')}); epic orchestration halted.`;
          await this.haltForReviewerTreeModification(epic, reason, now);
          return { allowDelivery: false };
        }
      }

      // Enforce same-model-family opening warning if reviewer matches any worker family.
      let summary = outcome.summary;
      if (epic.reviewer_agent) {
        const children = readEpicOrchestrationChildren(this.db, epic.id);
        const workers = this.participatingWorkers(epic, children);
        const reviewerEffModel = this.resolveEffectiveCodingModel(
          epic.reviewer_agent,
          epic.reviewer_model,
        );
        const reviewerFamily = inferModelFamily(epic.reviewer_agent, reviewerEffModel);
        const matchingWorkers = workers.filter((w) => {
          const wf = inferModelFamily(w.agent, w.effectiveModel ?? w.model ?? null);
          return wf === reviewerFamily || (wf === 'unknown' && reviewerFamily === 'unknown');
        });
        if (matchingWorkers.length > 0 && !summary.includes('Same-model-family review:')) {
          const reviewerLabel = formatAgentModelLabel(
            epic.reviewer_agent,
            epic.reviewer_model ?? reviewerEffModel,
          );
          const workerLabels = [
            ...new Set(
              matchingWorkers.map((w) =>
                formatAgentModelLabel(w.agent, w.model ?? w.effectiveModel ?? null),
              ),
            ),
          ].join(', ');
          const warn = sameModelFamilyWarning(reviewerLabel, workerLabels);
          summary = `${warn}\n\n${summary}`;
        }
      }

      updateEpicOrchestration(this.db, epic.id, {
        state: 'running',
        reviewer_baseline_head: null,
        reviewer_baseline_status: null,
        updated_at: now,
      });
      return { allowDelivery: true, summary };
    }

    // Worker completed
    const child =
      readEpicOrchestrationChildBySession(this.db, epic.id, sessionId) ??
      (epic.active_child_key
        ? readEpicOrchestrationChild(this.db, epic.id, epic.active_child_key)
        : null);

    if (child) {
      const agentSessionId = sessionInfo?.agentSessionId ?? child.worker_agent_session_id;
      const existingCommits = parseJsonStringArray(child.commits_json);
      const detectedCommits = await detectCommitsForChild(epic.worktree_cwd, child.child_key);
      const mergedCommits = [...new Set([...existingCommits, ...detectedCommits])];

      const workerFailed =
        outcome.status === 'exited' || outcome.status === 'error' || outcome.status === 'gone';
      const nextChildState: EpicChildStateRow = workerFailed
        ? 'failed'
        : child.state === 'complete'
          ? 'complete'
          : 'in_review';

      updateEpicOrchestrationChild(this.db, epic.id, child.child_key, {
        worker_agent_session_id: agentSessionId,
        commits_json: JSON.stringify(mergedCommits),
        state: nextChildState,
        ...(workerFailed ? { error: outcome.summary.slice(0, 500) } : { error: null }),
        updated_at: now,
      });
    }

    updateEpicOrchestration(this.db, epic.id, {
      state: 'running',
      active_child_key: null,
      updated_at: now,
    });
    return { allowDelivery: true };
  }

  private async haltForReviewerTreeModification(
    epic: EpicOrchestrationRow,
    reason: string,
    now: number,
  ): Promise<void> {
    updateEpicOrchestration(this.db, epic.id, {
      state: 'reviewer_modified_tree',
      error: reason,
      active_child_key: null,
      reviewer_baseline_head: null,
      reviewer_baseline_status: null,
      updated_at: now,
      finished_at: now,
    });
    deleteSubagentWatchesForParent(this.db, epic.orchestrator_chat_id);
    deletePlannerMailboxForChat(this.db, epic.orchestrator_chat_id);

    this.deps.logger?.warn(
      {
        epicOrchestrationId: epic.id,
        epicKey: epic.epic_key,
        orchestratorChatId: epic.orchestrator_chat_id,
        reviewerSessionId: epic.reviewer_session_id,
        worktreeCwd: epic.worktree_cwd,
        reason,
      },
      'epic orchestration halted: reviewer modified working tree',
    );

    await this.deps.plannerChats
      .appendNotice(epic.orchestrator_chat_id, 'error', reason)
      .catch(() => undefined);

    void this.deps.push
      .send({
        title: 'PocketAgent — epic orchestration stopped',
        body: `${epic.epic_key}: reviewer modified the working tree; epic orchestration halted.`,
        url: `/#/planner/${encodeURIComponent(epic.orchestrator_chat_id)}`,
        tag: `epic-orchestration-modified-${epic.id}`,
      })
      .catch(() => undefined);

    if (epic.delivery_id) {
      this.deliverySettler?.(epic.delivery_id, epic.webhook_id, 'failed', reason);
    }
  }

  /**
   * Called by `PlannerChatService` right after `finishTurn` commits
   * `completePlannerTurnAndCommitMailbox` (and on `interrupt`).
   */
  onOrchestratorTurnFinished(
    chatId: string,
    opts: { isError: boolean; interrupted?: boolean },
  ): void {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic) return;
    if (!isLiveEpicOrchestrationState(epic.state)) {
      if (epic.delivery_id) {
        const failed = epic.state === 'reviewer_modified_tree' || epic.state === 'failed';
        this.deliverySettler?.(
          epic.delivery_id,
          epic.webhook_id,
          failed ? 'failed' : 'succeeded',
          failed ? (epic.error ?? 'Epic orchestration stopped.') : null,
        );
      }
      return;
    }

    const now = this.now();

    if (opts.isError || opts.interrupted) {
      const hasPending =
        readSubagentWatchesForParent(this.db, chatId).length > 0 ||
        readUnclaimedPlannerMailbox(this.db, chatId).length > 0 ||
        readPlannerTimer(this.db, chatId) !== null;
      if (!hasPending) {
        const reason = opts.interrupted
          ? 'The epic orchestrator was interrupted.'
          : 'The epic orchestrator reported an error.';
        updateEpicOrchestration(this.db, epic.id, {
          state: 'failed',
          error: reason,
          active_child_key: null,
          updated_at: now,
          finished_at: now,
        });
        this.maxRoundsHitChats.delete(chatId);
        if (epic.delivery_id) {
          this.deliverySettler?.(epic.delivery_id, epic.webhook_id, 'failed', reason);
        }
      }
      return;
    }

    if (readSubagentWatchesForParent(this.db, chatId).length > 0) return;
    if (readUnclaimedPlannerMailbox(this.db, chatId).length > 0) return;
    if (readPlannerTimer(this.db, chatId) !== null) return;
    if (readPlannerQueuedPrompts(this.db, chatId).length > 0) return;

    const finalState = this.maxRoundsHitChats.has(chatId) ? 'max_rounds_reached' : 'completed';
    this.maxRoundsHitChats.delete(chatId);
    updateEpicOrchestration(this.db, epic.id, {
      state: finalState,
      active_child_key: null,
      updated_at: now,
      finished_at: now,
    });
    if (epic.delivery_id) {
      this.deliverySettler?.(epic.delivery_id, epic.webhook_id, 'succeeded', null);
    }
  }

  /** Called when an orchestrator chat is deleted or fails boot re-activation. */
  onOrchestratorChatFailed(chatId: string, reason: string): void {
    const epic = readEpicOrchestrationByChatId(this.db, chatId);
    if (!epic || !isLiveEpicOrchestrationState(epic.state)) return;
    const now = this.now();
    this.maxRoundsHitChats.delete(chatId);
    updateEpicOrchestration(this.db, epic.id, {
      state: 'failed',
      error: reason,
      active_child_key: null,
      updated_at: now,
      finished_at: now,
    });
    if (epic.delivery_id) {
      this.deliverySettler?.(epic.delivery_id, epic.webhook_id, 'failed', reason);
    }
  }

  /**
   * PA-199: after boot recovery finishes its initial pass, close out any
   * orphaned live epic orchestrations that have no active turn, watch, mailbox,
   * timer, or resuming subagent.
   */
  reconcileOrphanedOrchestrationsAfterBoot(): void {
    const now = this.now();
    for (const epic of readLiveEpicOrchestrations(this.db)) {
      const chatId = epic.orchestrator_chat_id;
      const children = readEpicOrchestrationChildren(this.db, epic.id);
      const anyChildActive = children.some((c) => this.isSessionActive(c.worker_session_id));
      const hasLife =
        this.deps.plannerChats.isBusy(chatId) ||
        readSubagentWatchesForParent(this.db, chatId).length > 0 ||
        readAllPlannerMailboxForChat(this.db, chatId).length > 0 ||
        readPlannerTimer(this.db, chatId) !== null ||
        readPlannerQueuedPrompts(this.db, chatId).length > 0 ||
        this.isSessionActive(epic.reviewer_session_id) ||
        anyChildActive;
      if (hasLife) continue;

      const reason =
        'The epic orchestration was interrupted before it could finish and had no resumable work.';
      updateEpicOrchestration(this.db, epic.id, {
        state: 'failed',
        error: reason,
        active_child_key: null,
        updated_at: now,
        finished_at: now,
      });
      if (epic.delivery_id) {
        this.deliverySettler?.(epic.delivery_id, epic.webhook_id, 'failed', reason);
      }
    }
  }
}
