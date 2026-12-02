import crypto from 'node:crypto';
import type {
  JiraReviewLoopConfig,
  JiraWebhookFilter,
  ReviewLoopLedger,
  SelectedReviewLoopReviewer,
} from '@pocketagent/protocol';
import {
  APPROVAL_LABELS,
  DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
  DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
  JIRA_PROMPT_TEMPLATE_ORCHESTRATOR,
  JIRA_PROMPT_TEMPLATE_REVIEW,
  JiraReviewLoopConfig as JiraReviewLoopConfigSchema,
  formatAgentModelLabel,
  inferModelFamily,
  isCustomClaudeProviderId,
  jiraTemplateVariables,
  renderJiraTemplate,
  reviewLoopActionBudget,
  sameModelFamilyWarning,
  selectReviewLoopReviewer,
} from '@pocketagent/protocol';
import type { AgentRegistry } from '../agents/registry.js';
import type { CustomClaudeProviderStore } from '../agents/custom-providers-store.js';
import type { Db, ReviewLoopRow, WebhookRow } from '../db/index.js';
import {
  deletePlannerMailboxForChat,
  deleteSubagentWatchesForParent,
  incrementReviewLoopActions,
  isLiveReviewLoopState,
  readAgentDefaults,
  readAllPlannerMailboxForChat,
  readLastSettledReviewLoopAtForIssue,
  readLiveReviewLoops,
  readPlannerTimer,
  readReviewLoop,
  readReviewLoopByChatId,
  readReviewLoopByDeliveryId,
  readReviewLoopsForIssue,
  readSubagentWatchesForParent,
  readUnclaimedPlannerMailbox,
  readWebhook,
  readWebhookIssueSession,
  updateReviewLoop,
  upsertReviewLoop,
  upsertWebhookIssueSession,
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

/** Maximum time for a `git rev-parse` / `git status` snapshot before failing closed. */
const GIT_SNAPSHOT_TIMEOUT_MS = 15_000;

export interface GitTreeSnapshot {
  head: string;
  status: string;
}

export interface ReviewLoopLedgerView extends ReviewLoopLedger {
  selectedReviewer: SelectedReviewLoopReviewer | null;
  configuredReviewers: Array<{
    agent: string;
    model: string | null;
    effectiveModel: string | null;
    family: string;
  }>;
}

export type StartSubagentReviewCheckResult =
  | { ok: false; error: string }
  | {
      ok: true;
      effectiveRole: 'worker' | 'reviewer';
      skipPermissions: boolean;
      model: string | null;
      prompt: string;
      baseline: GitTreeSnapshot | null;
      reviewerFamily: string | null;
      sameFamilyWarning: string | null;
      terminateOldReviewerId: string | null;
    };

export type SendInstructionReviewCheckResult =
  | { ok: false; error: string }
  | {
      ok: true;
      skipPermissions: boolean;
      model: string | null;
    };

export interface ReviewLoopServiceDeps {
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
// Pure configuration, trigger, and approval predicates
// ---------------------------------------------------------------------------

export function parseReviewLoopConfig(
  rawJson: string | null | undefined,
): JiraReviewLoopConfig | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson);
    const res = JiraReviewLoopConfigSchema.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

export function hasJiraLabel(labels: readonly string[], want: string): boolean {
  const target = want.trim().toLowerCase();
  if (!target) return false;
  return labels.some((l) => l.trim().toLowerCase() === target);
}

/**
 * Matches affirmative implementation approval phrases in a human comment
 * (`"go ahead"`, `"approve"`, `"approved"`, `"fix it"`), rejecting obvious
 * negations (`"do not approve"`, `"not yet approved"`, `"waiting for approval"`,
 * `"before approval"`, `"don't go ahead"`).
 */
export function isApprovalCommentText(rawBody: string): boolean {
  // Drop quoted lines (`> ...` or Jira `{quote}...{quote}`) so quoting a prior
  // prompt or template instruction never self-approves a ticket.
  const withoutQuotes = rawBody
    .replace(/\{quote\}[\s\S]*?\{quote\}/gi, ' ')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('>'))
    .join('\n')
    .trim();
  if (!withoutQuotes) return false;

  const lower = withoutQuotes.toLowerCase();
  // Reject explicit negations or pending-approval phrasing.
  if (
    /\b(?:not|don'?t|do\s+not|never|no|without|before|awaiting|waiting\s+for|pending|needs?|requires?)\s+(?:yet\s+)?(?:to\s+)?(?:approve|approved|approval|go\s+ahead|fix\s+it)\b/.test(
      lower,
    )
  ) {
    return false;
  }

  // Affirmative phrases as defined by PocketAgent's Jira templates.
  if (/\bgo\s+ahead\b/.test(lower)) return true;
  if (/\bfix\s+it\b/.test(lower)) return true;
  if (/(?:^|[\s,!.;:-])(?:please\s+)?(?:lgtm|approved?)(?:[\s,!.;:-]|$)/.test(lower)) {
    return true;
  }
  return false;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function isAgentAuthoredComment(
  comment: Record<string, unknown>,
  excludedLower: ReadonlySet<string>,
): boolean {
  if (excludedLower.size === 0) return false;
  const author = asRecord(comment['author']);
  const candidates = [
    str(author['displayName']),
    str(author['name']),
    str(author['key']),
    str(author['emailAddress']),
    str(author['accountId']),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
  return candidates.some((c) => excludedLower.has(c));
}

/**
 * Determine whether a Jira issue has implementation approval, matching the
 * existing Jira prompt presets:
 * - Any label in `APPROVAL_LABELS` (`approve`, `approved`, `approval`), OR
 * - A non-agent human comment saying `"go ahead"`, `"approve"`, `"approved"`,
 *   or `"fix it"`.
 *
 * `agent-ready` alone is NEVER implementation approval.
 */
export function hasImplementationApproval(
  facts: JiraEventFacts,
  payload: unknown,
  opts?: { agentIdentity?: string; excludeActors?: readonly string[] },
): boolean {
  // 1. Approval label on the issue.
  if (facts.labels.some((l) => APPROVAL_LABELS.has(l.trim().toLowerCase()))) {
    return true;
  }

  // 2. Non-agent comment carrying an approval phrase.
  const excludedLower = new Set<string>();
  if (opts?.agentIdentity?.trim()) excludedLower.add(opts.agentIdentity.trim().toLowerCase());
  for (const a of opts?.excludeActors ?? []) {
    if (a.trim()) excludedLower.add(a.trim().toLowerCase());
  }

  const root = asRecord(payload);
  const rootComment = asRecord(root['comment']);
  const rootBody = str(rootComment['body']);
  if (rootBody && !isAgentAuthoredComment(rootComment, excludedLower)) {
    if (isApprovalCommentText(rootBody)) return true;
  }

  const fields = asRecord(asRecord(root['issue'])['fields']);
  const commentsRaw = asRecord(fields['comment'])['comments'];
  if (Array.isArray(commentsRaw)) {
    for (const entry of commentsRaw) {
      const rec = asRecord(entry);
      const body = str(rec['body']);
      if (!body || isAgentAuthoredComment(rec, excludedLower)) continue;
      if (isApprovalCommentText(body)) return true;
    }
  }

  return false;
}

/**
 * Returns the webhook's `JiraReviewLoopConfig` if this Jira delivery should
 * engage review-loop orchestration, or `null` if normal webhook handling must
 * run unmodified (PA-198 "When it engages").
 */
export function shouldEngageReviewLoop(
  hook: WebhookRow,
  facts: JiraEventFacts,
  payload: unknown,
  filter: JiraWebhookFilter,
): JiraReviewLoopConfig | null {
  if (hook.type !== 'jira') return null;
  const cfg = parseReviewLoopConfig(hook.review_loop_json);
  if (!cfg || !cfg.enabled) return null;
  if (!cfg.orchestratorAgent?.trim()) return null;
  if (cfg.reviewers.length === 0) return null;

  const triggerLabel = cfg.triggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL;
  if (!hasJiraLabel(facts.labels, triggerLabel)) return null;
  if (!hasJiraLabel(facts.labels, 'agent-ready')) return null;

  if (
    !hasImplementationApproval(facts, payload, {
      agentIdentity: hook.agent_identity,
      excludeActors: filter.excludeActors ?? [],
    })
  ) {
    return null;
  }

  return cfg;
}

// ---------------------------------------------------------------------------
// Git read-only tree snapshot (argv-only, no shell, sanitized child env)
// ---------------------------------------------------------------------------

/**
 * Capture `HEAD` and `git status --porcelain --untracked-files=all` for a
 * worktree. Returns `null` if `cwd` is not a git working tree (or git failed).
 */
export async function captureGitTreeSnapshot(cwd: string): Promise<GitTreeSnapshot | null> {
  const env = buildChildEnv({ cwd });
  try {
    const inside = await execSafeGit(['rev-parse', '--is-inside-work-tree'], {
      cwd,
      env,
      timeout: GIT_SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    if (inside.stdout.trim() !== 'true') return null;
  } catch {
    return null;
  }

  let head = '(unborn)';
  try {
    const rev = await execSafeGit(['rev-parse', 'HEAD'], {
      cwd,
      env,
      timeout: GIT_SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    head = rev.stdout.trim();
  } catch {
    // Unborn branch with zero commits keeps '(unborn)'.
  }

  try {
    const status = await execSafeGit(['status', '--porcelain', '--untracked-files=all'], {
      cwd,
      env,
      timeout: GIT_SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { head, status: status.stdout };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Orchestrator prompt builder
// ---------------------------------------------------------------------------

export function buildReviewLoopOrchestratorPrompt(args: {
  hook: WebhookRow;
  deliveryId: string;
  payload: unknown;
  reviewLoop: JiraReviewLoopConfig;
  worktreeCwd: string;
  workerAgent: string;
  workerModel: string | null;
  workerEffectiveModel: string | null;
  workerFamily: string;
  existingWorkerSessionId: string | null;
  selectedReviewer: SelectedReviewLoopReviewer;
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
    args.reviewLoop.orchestratorPromptTemplate?.trim() || JIRA_PROMPT_TEMPLATE_ORCHESTRATOR;
  const rendered = renderJiraTemplate(template, vars, { nonce });

  const reviewTemplate =
    args.reviewLoop.reviewPromptTemplate?.trim() || JIRA_PROMPT_TEMPLATE_REVIEW;
  const renderedReviewPrompt = renderJiraTemplate(reviewTemplate, vars, {
    nonce: crypto.randomBytes(8).toString('hex'),
  });

  const reviewerLines = args.configuredReviewers.map((r, i) => {
    const label = formatAgentModelLabel(r.agent, r.model ?? r.effectiveModel);
    return `  ${i + 1}. ${label} [family: ${r.family}]`;
  });

  const workerLabel = formatAgentModelLabel(
    args.workerAgent,
    args.workerModel ?? args.workerEffectiveModel,
  );
  const selectedLabel = formatAgentModelLabel(
    args.selectedReviewer.agent,
    args.selectedReviewer.model ?? args.selectedReviewer.effectiveModel,
  );

  const serverContext = [
    '## Server-Prepared Review Loop Context (Authoritative)',
    `- Worktree path: \`${args.worktreeCwd}\``,
    `- Worker: \`${workerLabel}\` (family: \`${args.workerFamily}\`)`,
    `- Existing worker session: ${
      args.existingWorkerSessionId
        ? `\`${args.existingWorkerSessionId}\` (reuse via \`send_instruction\`)`
        : 'none (start with `start_subagent_session`, `role: "worker"`)'
    }`,
    `- Selected reviewer: \`${selectedLabel}\` (family: \`${args.selectedReviewer.family}\`${
      args.selectedReviewer.sameFamily
        ? `, SAME FAMILY — reviewer MUST open with: ${args.selectedReviewer.sameFamilyWarning}`
        : ', cross-family'
    })`,
    `- Reviewer priority list:\n${reviewerLines.join('\n')}`,
    `- Review rounds: \`${args.round} / ${args.maxRounds}\` (server-enforced cap)`,
    `- Subagent action budget: \`${args.actionsUsed} / ${args.maxActions}\``,
    '',
    '### Reference Review Prompt (for reviewer rounds)',
    'When starting a reviewer subagent, include the following review instructions (plus any same-model-family opening warning if required):',
    '```',
    renderedReviewPrompt.text,
    '```',
  ].join('\n');

  return {
    text: `${rendered.text}\n\n${serverContext}`,
    truncated: rendered.truncated || renderedReviewPrompt.truncated,
  };
}

// ---------------------------------------------------------------------------
// ReviewLoopService
// ---------------------------------------------------------------------------

export class ReviewLoopService {
  private readonly db: Db;
  /** Settler callback wired by `WebhookService` so loop completion settles the delivery row cleanly. */
  private deliverySettler:
    | ((deliveryId: string, webhookId: string, status: 'succeeded' | 'failed', error: string | null) => void)
    | null = null;
  /** Boot-gate session lookup wired by `DurableTurnsService` (PA-199). */
  private isSessionResuming: (sessionId: string) => boolean = () => false;
  /** Track chats where a reviewer spawn past `maxRounds` was refused so final state records `max_rounds_reached`. */
  private readonly maxRoundsHitChats = new Set<string>();

  constructor(private readonly deps: ReviewLoopServiceDeps) {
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

  /** True if `chatId` owns a row in `review_loops`. */
  isOrchestratorChat(chatId: string): boolean {
    return readReviewLoopByChatId(this.db, chatId) !== null;
  }

  /** True if `deliveryId` is currently owned by a review loop row. */
  isReviewLoopDelivery(deliveryId: string): boolean {
    return readReviewLoopByDeliveryId(this.db, deliveryId) !== null;
  }

  /**
   * True if `loop` is currently live (PA-198 echo rule & overlap):
   * - ledger state is non-terminal (`running` / `awaiting_worker` / `awaiting_reviewer`), OR
   * - orchestrator chat is busy (mid-turn, parked approval, or PA-199 boot gate), OR
   * - a worker/reviewer subagent has an active watch or is busy/resuming, OR
   * - the orchestrator chat's mailbox is non-empty.
   */
  isLoopLive(loop: ReviewLoopRow): boolean {
    if (isLiveReviewLoopState(loop.state)) return true;
    const chatId = loop.orchestrator_chat_id;
    if (this.deps.plannerChats.isBusy(chatId)) return true;
    if (readSubagentWatchesForParent(this.db, chatId).length > 0) return true;
    if (readAllPlannerMailboxForChat(this.db, chatId).length > 0) return true;
    if (this.isSessionActive(loop.worker_session_id)) return true;
    if (this.isSessionActive(loop.reviewer_session_id)) return true;
    return false;
  }

  private isSessionActive(sessionId: string | null): boolean {
    if (!sessionId) return false;
    if (this.isSessionResuming(sessionId)) return true;
    const info = this.deps.sessions.find(sessionId);
    return info !== null && (info.busy || info.status === 'starting');
  }

  /** PA-197 / PA-198: whether any review loop for `issueKey` (across all webhooks) is currently live. */
  hasLiveLoopForIssue(issueKey: string): boolean {
    return readReviewLoopsForIssue(this.db, issueKey).some((loop) => this.isLoopLive(loop));
  }

  /** Overlap check scoped to one webhook and issue key. */
  hasLiveLoopForWebhookIssue(webhookId: string, issueKey: string): boolean {
    const loop = readReviewLoop(this.db, webhookId, issueKey);
    return loop !== null && this.isLoopLive(loop);
  }

  /** True when `deliveryId` belongs to a live review loop (used by `WebhookService.sweep` / `isRunActive`). */
  isDeliveryLive(deliveryId: string): boolean {
    const loop = readReviewLoopByDeliveryId(this.db, deliveryId);
    return loop !== null && this.isLoopLive(loop);
  }

  /** PA-197: most recent review loop finish time for `issueKey`, feeding the echo grace window. */
  lastSettledAtForIssue(issueKey: string): number | null {
    return readLastSettledReviewLoopAtForIssue(this.db, issueKey);
  }

  /** PA-199: delivery IDs owned by currently live review loops that must survive boot cleanup. */
  liveDeliveryIdsForBoot(): string[] {
    const ids: string[] = [];
    for (const loop of readLiveReviewLoops(this.db)) {
      if (loop.delivery_id) ids.push(loop.delivery_id);
    }
    return ids;
  }

  /** Resolve a coding agent's effective model string for model-family classification. */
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

  /** Build the reviewer priority list + selected reviewer for a worker & webhook config. */
  resolveReviewerSelection(
    workerAgent: string,
    workerModel: string | null,
    reviewLoop: JiraReviewLoopConfig,
  ): {
    workerEffectiveModel: string | null;
    workerFamily: string;
    configuredReviewers: Array<{
      agent: string;
      model: string | null;
      effectiveModel: string | null;
      family: string;
    }>;
    selectedReviewer: SelectedReviewLoopReviewer | null;
  } {
    const workerEffectiveModel = this.resolveEffectiveCodingModel(workerAgent, workerModel);
    const workerFamily = inferModelFamily(workerAgent, workerEffectiveModel);
    const configuredReviewers = reviewLoop.reviewers.map((entry) => {
      const model = entry.model?.trim() || null;
      const effectiveModel = this.resolveEffectiveCodingModel(entry.agent, model);
      return {
        agent: entry.agent,
        model,
        effectiveModel,
        family: inferModelFamily(entry.agent, effectiveModel),
      };
    });
    const selectedReviewer = selectReviewLoopReviewer(
      { agent: workerAgent, model: workerModel, effectiveModel: workerEffectiveModel },
      configuredReviewers,
    );
    return { workerEffectiveModel, workerFamily, configuredReviewers, selectedReviewer };
  }

  /**
   * Create or reset a `review_loops` ledger row for `(hook, issueKey)` and
   * clear any stale `maxRoundsHit` latch.
   */
  openOrResetLoop(args: {
    hook: WebhookRow;
    reviewLoop: JiraReviewLoopConfig;
    issueKey: string;
    orchestratorChatId: string;
    worktreeCwd: string;
    workerSessionId: string | null;
    workerAgentSessionId: string | null;
    workerAgent: string;
    workerModel: string | null;
    deliveryId: string;
  }): ReviewLoopRow {
    const now = this.now();
    const existing = readReviewLoop(this.db, args.hook.id, args.issueKey);
    const maxRounds = args.reviewLoop.maxRounds || DEFAULT_REVIEW_LOOP_MAX_ROUNDS;
    const maxActions = reviewLoopActionBudget(maxRounds);
    const workersSkipPermissions =
      args.hook.skip_permissions === 1 && args.reviewLoop.workersInheritSkipPermissions === true
        ? 1
        : 0;
    this.maxRoundsHitChats.delete(args.orchestratorChatId);
    if (existing?.orchestrator_chat_id) {
      this.maxRoundsHitChats.delete(existing.orchestrator_chat_id);
    }

    return upsertReviewLoop(this.db, {
      id: existing?.id ?? crypto.randomUUID(),
      webhook_id: args.hook.id,
      issue_key: args.issueKey,
      orchestrator_chat_id: args.orchestratorChatId,
      worktree_cwd: args.worktreeCwd,
      worker_session_id: args.workerSessionId,
      worker_agent_session_id: args.workerAgentSessionId,
      worker_agent: args.workerAgent,
      worker_model: args.workerModel,
      reviewer_session_id: null,
      reviewer_agent: null,
      reviewer_model: null,
      round: 0,
      max_rounds: maxRounds,
      actions_used: 0,
      max_actions: maxActions,
      state: 'running',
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
  }

  /**
   * Read-only ledger snapshot for `get_review_loop`.
   */
  getLedgerForChat(chatId: string): ReviewLoopLedgerView | null {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return null;
    const hook = readWebhook(this.db, loop.webhook_id);
    const cfg = hook ? parseReviewLoopConfig(hook.review_loop_json) : null;
    const workerEffectiveModel = this.resolveEffectiveCodingModel(
      loop.worker_agent,
      loop.worker_model,
    );
    const workerFamily = inferModelFamily(loop.worker_agent, workerEffectiveModel);

    let configuredReviewers: ReviewLoopLedgerView['configuredReviewers'] = [];
    let selectedReviewer: SelectedReviewLoopReviewer | null = null;
    if (cfg && cfg.reviewers.length > 0) {
      const sel = this.resolveReviewerSelection(loop.worker_agent, loop.worker_model, cfg);
      configuredReviewers = sel.configuredReviewers;
      selectedReviewer = sel.selectedReviewer;
    }

    return {
      id: loop.id,
      webhookId: loop.webhook_id,
      issueKey: loop.issue_key,
      orchestratorChatId: loop.orchestrator_chat_id,
      worktreeCwd: loop.worktree_cwd,
      workerSessionId: loop.worker_session_id,
      workerAgentSessionId: loop.worker_agent_session_id,
      workerAgent: loop.worker_agent,
      workerModel: loop.worker_model,
      workerFamily,
      reviewerSessionId: loop.reviewer_session_id,
      reviewerAgent: loop.reviewer_agent,
      reviewerModel: loop.reviewer_model,
      round: loop.round,
      maxRounds: loop.max_rounds,
      remainingRounds: Math.max(0, loop.max_rounds - loop.round),
      actionsUsed: loop.actions_used,
      maxActions: loop.max_actions,
      state: loop.state,
      lastReviewerFamily: loop.last_reviewer_family,
      workersSkipPermissions: loop.workers_skip_permissions === 1,
      error: loop.error,
      createdAt: loop.created_at,
      updatedAt: loop.updated_at,
      finishedAt: loop.finished_at,
      selectedReviewer,
      configuredReviewers,
    };
  }

  /**
   * Check whether `chatId`'s review-loop action budget (`(maxRounds + 1) × 2`)
   * or stopped state forbids another subagent action.
   * Returns `null` when `chatId` is NOT a review-loop orchestration chat (so
   * the caller falls back to the standard wake-turn budget).
   */
  checkActionBudgetForChat(chatId: string): { exhausted: boolean; reason?: string } | null {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return null;
    if (loop.state === 'reviewer_modified_tree') {
      return {
        exhausted: true,
        reason: 'Review loop stopped because the reviewer modified the working tree.',
      };
    }
    if (loop.actions_used >= loop.max_actions) {
      return {
        exhausted: true,
        reason: `Review loop subagent action budget exhausted (${loop.actions_used}/${loop.max_actions} actions used).`,
      };
    }
    return { exhausted: false };
  }

  /** Increment durable `actions_used` on the chat's review loop, if any. Returns true if handled. */
  recordActionForChat(chatId: string): boolean {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return false;
    incrementReviewLoopActions(this.db, loop.id, this.now());
    return true;
  }

  /**
   * Evaluate live + ledger permission inheritance for workers & reviewers.
   * Fails closed if the webhook was deleted or either toggle was turned off.
   */
  private effectiveWorkersSkipPermissions(loop: ReviewLoopRow): boolean {
    if (loop.workers_skip_permissions !== 1) return false;
    const hook = readWebhook(this.db, loop.webhook_id);
    if (!hook || hook.skip_permissions !== 1) return false;
    const cfg = parseReviewLoopConfig(hook.review_loop_json);
    return cfg?.workersInheritSkipPermissions === true;
  }

  /**
   * Server-side enforcement before `start_subagent_session` spawns a coding
   * subagent inside a review-loop orchestration chat:
   * - Refuses if `state === 'reviewer_modified_tree'`.
   * - Refuses past `max_actions` (`(maxRounds + 1) × 2`).
   * - Determines `effectiveRole` (`worker` vs `reviewer`) so omitting `role`
   *   cannot evade `maxRounds` or the read-only git check once a worker exists.
   * - Enforces `round < max_rounds` strictly on the server for reviewers.
   * - Captures `HEAD` + `git status --porcelain` baseline before reviewer runs.
   * - Propagates explicit `skipPermissions` when enabled on the webhook + loop.
   * - Computes same-model-family warning and injects the requirement into the
   *   reviewer prompt when needed.
   */
  async beforeStartCodingSubagent(
    chatId: string,
    args: {
      role?: 'worker' | 'reviewer' | undefined;
      cwd: string;
      agent: string;
      model?: string | null | undefined;
      prompt: string;
    },
  ): Promise<StartSubagentReviewCheckResult | null> {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return null;

    if (loop.state === 'reviewer_modified_tree') {
      return {
        ok: false,
        error:
          'Refusing: review loop stopped because the reviewer modified the working tree. A human must inspect the worktree before restarting.',
      };
    }
    if (loop.actions_used >= loop.max_actions) {
      return {
        ok: false,
        error: `Refusing: review loop action budget exhausted (${loop.actions_used}/${loop.max_actions} subagent actions used).`,
      };
    }

    let effectiveRole: 'worker' | 'reviewer';
    if (args.role === 'reviewer') {
      effectiveRole = 'reviewer';
    } else if (args.role === 'worker') {
      if (loop.worker_session_id) {
        const workerInfo = this.deps.sessions.find(loop.worker_session_id);
        const canReuse =
          workerInfo !== null &&
          (workerInfo.status === 'running' ||
            workerInfo.status === 'starting' ||
            workerInfo.agentSessionId !== null);
        if (canReuse) {
          return {
            ok: false,
            error:
              `Refusing: review loop for ${loop.issue_key} already has worker session "${loop.worker_session_id}". ` +
              'Use send_instruction to continue the same worker session instead of starting a new one.',
          };
        }
      }
      effectiveRole = 'worker';
    } else {
      // Role omitted: initial spawn with no worker yet -> worker; once a worker
      // exists, any new `start_subagent_session` in this loop is a reviewer.
      effectiveRole = loop.worker_session_id === null ? 'worker' : 'reviewer';
    }

    const skipPermissions = this.effectiveWorkersSkipPermissions(loop);

    if (effectiveRole === 'worker') {
      return {
        ok: true,
        effectiveRole: 'worker',
        skipPermissions,
        model: args.model?.trim() || loop.worker_model || null,
        prompt: args.prompt,
        baseline: null,
        reviewerFamily: null,
        sameFamilyWarning: null,
        terminateOldReviewerId: null,
      };
    }

    // ---- Reviewer path: enforce maxRounds, tree match, and git baseline ----
    if (loop.round >= loop.max_rounds) {
      this.maxRoundsHitChats.add(chatId);
      return {
        ok: false,
        error:
          `Refusing: review loop for ${loop.issue_key} has already reached its maximum of ${loop.max_rounds} review round(s) ` +
          `(${loop.round}/${loop.max_rounds}). Post the final comment with any remaining open items, transition ${loop.issue_key} to In Review, and remove the agent-ready label.`,
      };
    }

    if (treeRootOf(args.cwd) !== treeRootOf(loop.worktree_cwd)) {
      return {
        ok: false,
        error: `Refusing: reviewer must run in the ticket worktree "${loop.worktree_cwd}", not "${args.cwd}".`,
      };
    }

    const baseline = await captureGitTreeSnapshot(loop.worktree_cwd);

    const reviewerModel = args.model?.trim() || null;
    const workerEffModel = this.resolveEffectiveCodingModel(loop.worker_agent, loop.worker_model);
    const workerFamily = inferModelFamily(loop.worker_agent, workerEffModel);
    const reviewerEffModel = this.resolveEffectiveCodingModel(args.agent, reviewerModel);
    const reviewerFamily = inferModelFamily(args.agent, reviewerEffModel);
    const sameFamily =
      reviewerFamily === workerFamily ||
      (reviewerFamily === 'unknown' && workerFamily === 'unknown');

    let sameFamilyWarn: string | null = null;
    let prompt = args.prompt;
    if (sameFamily) {
      const reviewerLabel = formatAgentModelLabel(args.agent, reviewerModel ?? reviewerEffModel);
      const workerLabel = formatAgentModelLabel(
        loop.worker_agent,
        loop.worker_model ?? workerEffModel,
      );
      sameFamilyWarn = sameModelFamilyWarning(reviewerLabel, workerLabel);
      if (!prompt.includes(sameFamilyWarn)) {
        prompt = `IMPORTANT: This is a same-model-family review. You MUST open your review with this exact line:\n${sameFamilyWarn}\n\n${prompt}`;
      }
    }

    let terminateOldReviewerId: string | null = null;
    if (loop.reviewer_session_id && loop.reviewer_session_id !== loop.worker_session_id) {
      const oldInfo = this.deps.sessions.find(loop.reviewer_session_id);
      if (oldInfo && !oldInfo.busy && oldInfo.status === 'running') {
        terminateOldReviewerId = loop.reviewer_session_id;
      }
    }

    return {
      ok: true,
      effectiveRole: 'reviewer',
      skipPermissions,
      model: reviewerModel,
      prompt,
      baseline,
      reviewerFamily,
      sameFamilyWarning: sameFamilyWarn,
      terminateOldReviewerId,
    };
  }

  /** Record a newly spawned worker or reviewer in `review_loops` (and `webhook_issue_sessions` for workers). */
  afterStartCodingSubagent(
    chatId: string,
    args: {
      effectiveRole: 'worker' | 'reviewer';
      sessionId: string;
      agentSessionId: string | null;
      agent: string;
      model: string | null;
      baseline: GitTreeSnapshot | null;
      reviewerFamily: string | null;
    },
  ): void {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return;
    const now = this.now();

    if (args.effectiveRole === 'worker') {
      updateReviewLoop(this.db, loop.id, {
        worker_session_id: args.sessionId,
        worker_agent_session_id: args.agentSessionId ?? loop.worker_agent_session_id,
        worker_agent: args.agent,
        worker_model: args.model,
        state: 'awaiting_worker',
        updated_at: now,
      });
      this.syncWorkerIssueSession(loop, args.sessionId, args.agentSessionId, args.agent, now);
    } else {
      updateReviewLoop(this.db, loop.id, {
        round: loop.round + 1,
        reviewer_session_id: args.sessionId,
        reviewer_agent: args.agent,
        reviewer_model: args.model,
        last_reviewer_family: args.reviewerFamily,
        state: 'awaiting_reviewer',
        reviewer_baseline_head: args.baseline?.head ?? null,
        reviewer_baseline_status: args.baseline?.status ?? null,
        updated_at: now,
      });
    }
  }

  /**
   * Server-side enforcement before `send_instruction` runs inside a review-loop
   * orchestration chat.
   */
  beforeSendInstruction(
    chatId: string,
    sessionId: string,
  ): SendInstructionReviewCheckResult | null {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return null;

    if (loop.state === 'reviewer_modified_tree') {
      return {
        ok: false,
        error:
          'Refusing: review loop stopped because the reviewer modified the working tree. A human must inspect the worktree before restarting.',
      };
    }
    if (loop.actions_used >= loop.max_actions) {
      return {
        ok: false,
        error: `Refusing: review loop action budget exhausted (${loop.actions_used}/${loop.max_actions} subagent actions used).`,
      };
    }
    if (loop.reviewer_session_id === sessionId && sessionId !== loop.worker_session_id) {
      return {
        ok: false,
        error:
          'Refusing: do not use send_instruction on a reviewer session. Start a new review round with start_subagent_session (role: "reviewer") so round limits and read-only tree verification are enforced.',
      };
    }

    return {
      ok: true,
      skipPermissions: this.effectiveWorkersSkipPermissions(loop),
      model: loop.worker_model,
    };
  }

  /** Record a `send_instruction` call into the worker session (handling live or resumed session ids). */
  afterSendInstruction(
    chatId: string,
    sessionId: string,
    agentSessionId: string | null,
  ): void {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return;
    const now = this.now();
    updateReviewLoop(this.db, loop.id, {
      worker_session_id: sessionId,
      worker_agent_session_id: agentSessionId ?? loop.worker_agent_session_id,
      state: 'awaiting_worker',
      updated_at: now,
    });
    this.syncWorkerIssueSession(
      loop,
      sessionId,
      agentSessionId ?? loop.worker_agent_session_id,
      loop.worker_agent,
      now,
    );
  }

  /** Keep `webhook_issue_sessions` pointing at the worker's coding conversation (never the orchestrator). */
  private syncWorkerIssueSession(
    loop: ReviewLoopRow,
    sessionId: string,
    agentSessionId: string | null,
    agent: string,
    now: number,
  ): void {
    const hook = readWebhook(this.db, loop.webhook_id);
    if (!hook || hook.conversation_mode !== 'per-issue') return;
    const existing = readWebhookIssueSession(this.db, loop.webhook_id, loop.issue_key);
    upsertWebhookIssueSession(this.db, {
      webhook_id: loop.webhook_id,
      issue_key: loop.issue_key,
      session_id: sessionId,
      agent_session_id: agentSessionId ?? existing?.agent_session_id ?? null,
      planner_chat_id: null,
      agent,
      cwd: loop.worktree_cwd,
      host_id: null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
  }

  /**
   * Hook called by `SubagentSupervisor` immediately before delivering a coding
   * subagent's completion into its parent chat's mailbox (covers normal turn
   * completion, unexpected termination, and boot watch flush after restart).
   *
   * For a reviewer subagent, verifies `HEAD` + `git status --porcelain` against
   * the pre-review baseline. If either changed, halts the loop immediately
   * (`state = 'reviewer_modified_tree'`), appends an error notice, sends a push
   * notification, settles the delivery as failed, and suppresses mailbox
   * delivery so the loop stops cold.
   */
  async onBeforeDeliverCodingSubagent(
    parentChatId: string,
    sessionId: string,
    outcome: { status: string; summary: string },
  ): Promise<{ allowDelivery: boolean; summary?: string }> {
    const loop = readReviewLoopByChatId(this.db, parentChatId);
    if (!loop) return { allowDelivery: true };

    if (loop.state === 'reviewer_modified_tree') {
      return { allowDelivery: false };
    }

    const now = this.now();
    const sessionInfo = this.deps.sessions.find(sessionId);

    // Worker completed
    if (loop.worker_session_id === sessionId) {
      const agentSessionId = sessionInfo?.agentSessionId ?? loop.worker_agent_session_id;
      updateReviewLoop(this.db, loop.id, {
        worker_agent_session_id: agentSessionId,
        state: 'running',
        updated_at: now,
      });
      this.syncWorkerIssueSession(loop, sessionId, agentSessionId, loop.worker_agent, now);
      return { allowDelivery: true };
    }

    // Reviewer completed
    if (loop.reviewer_session_id === sessionId || loop.state === 'awaiting_reviewer') {
      const hasBaseline =
        loop.reviewer_baseline_head !== null || loop.reviewer_baseline_status !== null;
      if (hasBaseline) {
        const after = await captureGitTreeSnapshot(loop.worktree_cwd);
        const headChanged = after === null || after.head !== loop.reviewer_baseline_head;
        const statusChanged = after === null || after.status !== loop.reviewer_baseline_status;
        if (headChanged || statusChanged) {
          const details: string[] = [];
          if (after === null) {
            details.push('worktree is no longer a readable git repository');
          } else {
            if (headChanged) {
              details.push(
                `HEAD changed (${loop.reviewer_baseline_head?.slice(0, 12)} → ${after.head.slice(0, 12)})`,
              );
            }
            if (statusChanged) {
              details.push('git status --porcelain changed');
            }
          }
          const reason = `Reviewer modified the working tree (${details.join('; ')}); review loop halted.`;
          await this.haltForReviewerTreeModification(loop, reason, now);
          return { allowDelivery: false };
        }
      }

      // Tree is verified unchanged. Ensure same-model-family warning is present
      // when reviewer and worker share a model family.
      let summary = outcome.summary;
      if (loop.reviewer_agent) {
        const workerEffModel = this.resolveEffectiveCodingModel(
          loop.worker_agent,
          loop.worker_model,
        );
        const workerFamily = inferModelFamily(loop.worker_agent, workerEffModel);
        const reviewerEffModel = this.resolveEffectiveCodingModel(
          loop.reviewer_agent,
          loop.reviewer_model,
        );
        const reviewerFamily = inferModelFamily(loop.reviewer_agent, reviewerEffModel);
        const sameFamily =
          reviewerFamily === workerFamily ||
          (reviewerFamily === 'unknown' && workerFamily === 'unknown');
        if (sameFamily && !summary.includes('Same-model-family review:')) {
          const warn = sameModelFamilyWarning(
            formatAgentModelLabel(loop.reviewer_agent, loop.reviewer_model ?? reviewerEffModel),
            formatAgentModelLabel(loop.worker_agent, loop.worker_model ?? workerEffModel),
          );
          summary = `${warn}\n\n${summary}`;
        }
      }

      updateReviewLoop(this.db, loop.id, {
        state: 'running',
        reviewer_baseline_head: null,
        reviewer_baseline_status: null,
        updated_at: now,
      });
      return { allowDelivery: true, summary };
    }

    return { allowDelivery: true };
  }

  private async haltForReviewerTreeModification(
    loop: ReviewLoopRow,
    reason: string,
    now: number,
  ): Promise<void> {
    updateReviewLoop(this.db, loop.id, {
      state: 'reviewer_modified_tree',
      error: reason,
      reviewer_baseline_head: null,
      reviewer_baseline_status: null,
      updated_at: now,
      finished_at: now,
    });
    deleteSubagentWatchesForParent(this.db, loop.orchestrator_chat_id);
    deletePlannerMailboxForChat(this.db, loop.orchestrator_chat_id);

    this.deps.logger?.warn(
      {
        loopId: loop.id,
        issueKey: loop.issue_key,
        orchestratorChatId: loop.orchestrator_chat_id,
        reviewerSessionId: loop.reviewer_session_id,
        worktreeCwd: loop.worktree_cwd,
        reason,
      },
      'review loop halted: reviewer modified working tree',
    );

    await this.deps.plannerChats
      .appendNotice(loop.orchestrator_chat_id, 'error', reason)
      .catch(() => undefined);

    // Privacy-safe push: issue key + status + deep link only, never diff contents.
    void this.deps.push
      .send({
        title: 'PocketAgent — review loop stopped',
        body: `${loop.issue_key}: reviewer modified the working tree; loop halted.`,
        url: `/#/planner/${encodeURIComponent(loop.orchestrator_chat_id)}`,
        tag: `review-loop-modified-${loop.id}`,
      })
      .catch(() => undefined);

    if (loop.delivery_id) {
      this.deliverySettler?.(loop.delivery_id, loop.webhook_id, 'failed', reason);
    }
  }

  /**
   * Called by `PlannerChatService` right after `finishTurn` commits
   * `completePlannerTurnAndCommitMailbox` (and on `interrupt`).
   *
   * When the orchestrator finishes a turn and has no pending subagent watch,
   * unclaimed mailbox message, timer, or queued prompt, the loop has concluded
   * and its webhook delivery settles.
   */
  onOrchestratorTurnFinished(
    chatId: string,
    opts: { isError: boolean; interrupted?: boolean },
  ): void {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop) return;
    if (!isLiveReviewLoopState(loop.state)) {
      // Ensure any still-open delivery row for an already-terminal loop settles.
      if (loop.delivery_id) {
        const failed = loop.state === 'reviewer_modified_tree' || loop.state === 'failed';
        this.deliverySettler?.(
          loop.delivery_id,
          loop.webhook_id,
          failed ? 'failed' : 'succeeded',
          failed ? (loop.error ?? 'Review loop stopped.') : null,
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
          ? 'The review-loop orchestrator was interrupted.'
          : 'The review-loop orchestrator reported an error.';
        updateReviewLoop(this.db, loop.id, {
          state: 'failed',
          error: reason,
          updated_at: now,
          finished_at: now,
        });
        this.maxRoundsHitChats.delete(chatId);
        if (loop.delivery_id) {
          this.deliverySettler?.(loop.delivery_id, loop.webhook_id, 'failed', reason);
        }
      }
      return;
    }

    // Still waiting on a worker/reviewer, mailbox wake, check_back_in timer, or queued prompt?
    if (readSubagentWatchesForParent(this.db, chatId).length > 0) return;
    if (readUnclaimedPlannerMailbox(this.db, chatId).length > 0) return;
    if (readPlannerTimer(this.db, chatId) !== null) return;
    if (readPlannerQueuedPrompts(this.db, chatId).length > 0) return;

    const finalState = this.maxRoundsHitChats.has(chatId) ? 'max_rounds_reached' : 'completed';
    this.maxRoundsHitChats.delete(chatId);
    updateReviewLoop(this.db, loop.id, {
      state: finalState,
      updated_at: now,
      finished_at: now,
    });
    if (loop.delivery_id) {
      this.deliverySettler?.(loop.delivery_id, loop.webhook_id, 'succeeded', null);
    }
  }

  /** Called when an orchestrator chat is deleted or fails boot re-activation. */
  onOrchestratorChatFailed(chatId: string, reason: string): void {
    const loop = readReviewLoopByChatId(this.db, chatId);
    if (!loop || !isLiveReviewLoopState(loop.state)) return;
    const now = this.now();
    this.maxRoundsHitChats.delete(chatId);
    updateReviewLoop(this.db, loop.id, {
      state: 'failed',
      error: reason,
      updated_at: now,
      finished_at: now,
    });
    if (loop.delivery_id) {
      this.deliverySettler?.(loop.delivery_id, loop.webhook_id, 'failed', reason);
    }
  }

  /**
   * PA-199: after boot recovery finishes its initial pass, close out any
   * orphaned live review loops that have no active turn, no watch, no mailbox,
   * no timer, and no resuming subject so nothing stays stuck `running` forever.
   */
  reconcileOrphanedLoopsAfterBoot(): void {
    const now = this.now();
    for (const loop of readLiveReviewLoops(this.db)) {
      const chatId = loop.orchestrator_chat_id;
      const hasLife =
        this.deps.plannerChats.isBusy(chatId) ||
        readSubagentWatchesForParent(this.db, chatId).length > 0 ||
        readAllPlannerMailboxForChat(this.db, chatId).length > 0 ||
        readPlannerTimer(this.db, chatId) !== null ||
        readPlannerQueuedPrompts(this.db, chatId).length > 0 ||
        this.isSessionActive(loop.worker_session_id) ||
        this.isSessionActive(loop.reviewer_session_id);
      if (hasLife) continue;

      const reason = 'The review loop was interrupted before it could finish and had no resumable work.';
      updateReviewLoop(this.db, loop.id, {
        state: 'failed',
        error: reason,
        updated_at: now,
        finished_at: now,
      });
      if (loop.delivery_id) {
        this.deliverySettler?.(loop.delivery_id, loop.webhook_id, 'failed', reason);
      }
    }
  }
}
