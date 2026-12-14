import { z } from 'zod';
import { EffortLevel } from './agent-events.js';
import { LIMITS } from './limits.js';
import { CronWorktreeMode } from './cron.js';
import { HubHostId } from './hub-registry.js';

/**
 * Inbound webhooks: an outside system starting agent work.
 *
 * The downstream half is the same as a scheduled job — one spec, one prompt, one
 * structured session — and both go through `runs/executor.ts`. What differs is
 * the trigger, and everything unusual in this file follows from it arriving from
 * outside the trust boundary carrying text a stranger wrote.
 */

/** Extensible by design: a new provider adds a member, not a new shape. */
export const WebhookType = z.enum(['jira', 'bamboo', 'forgejo-actions', 'forgejo-issue']);
export type WebhookType = z.infer<typeof WebhookType>;

/**
 * `hmac` proves the body came from someone holding the secret. `bearer` proves
 * only that the sender holds a token, authenticates nothing about the payload,
 * and rides in a header into every proxy log — it exists for senders that
 * cannot sign, and is never the default.
 */
export const WebhookAuthMode = z.enum(['hmac', 'bearer']);
export type WebhookAuthMode = z.infer<typeof WebhookAuthMode>;

/**
 * `per-delivery` mirrors a cron run exactly: one delivery, one fresh
 * conversation, one turn. `per-issue` resumes the conversation keyed on the
 * issue, so the agent already knows the issue's history — at the cost of a
 * transcript that grows for as long as people keep editing that ticket.
 */
export const WebhookConversationMode = z.enum(['per-delivery', 'per-issue']);
export type WebhookConversationMode = z.infer<typeof WebhookConversationMode>;

/**
 * What to do when another agent is mid-turn in the working tree a delivery
 * would run in (PA-11).
 *
 * Deliberately separate from `overlapPolicy`, which asks a different question:
 * that one is scoped to *this webhook's own conversation*, while a directory
 * can be occupied by another webhook entirely, by a scheduled job, or by a
 * human typing in a chat. One field could not express both, and folding them
 * would silently change what `skip` means.
 *
 * `queue` holds the delivery until the tree is free — it loses no work, it only
 * delays it. `allow` is the old behaviour, which was never a considered choice:
 * before this existed, nothing checked at all. The editor warns on `allow`
 * rather than refusing it, since two read-only runs in one directory is a
 * legitimate thing to want.
 */
export const WebhookDirectoryPolicy = z.enum(['queue', 'allow']);
export type WebhookDirectoryPolicy = z.infer<typeof WebhookDirectoryPolicy>;

/**
 * As `CronOverlapPolicy`, plus `queue`.
 *
 * Webhook-only: queueing a *cron* firing is a different question, tangled up
 * with the scheduler's deliberate refusal to catch up on a backlog (a week
 * offline would otherwise queue 168 hourly runs), so `CronOverlapPolicy` is
 * left alone. A superset, so every stored value still parses.
 */
export const WebhookOverlapPolicy = z.enum(['skip', 'allow', 'queue']);
export type WebhookOverlapPolicy = z.infer<typeof WebhookOverlapPolicy>;

/**
 * PA-170: how a webhook handles a project or plan key that has no explicit
 * `projectMap` / `planMap` row.
 *
 * - `off`: never consults detected routes (the default for existing webhooks on
 *   upgrade, so nothing changes silently).
 * - `suggest`: filters an unmapped key as today, carrying the detected folder
 *   and evidence in `reason` so a human can Accept (writing an explicit map
 *   row) or Dismiss. Default for new webhooks.
 * - `auto`: routes an *unambiguous* match automatically, recording
 *   `"auto-routed via <source>: …"` on the delivery row; anything ambiguous or
 *   weaker falls back to `suggest`.
 */
export const WebhookAutoRoute = z.enum(['off', 'suggest', 'auto']);
export type WebhookAutoRoute = z.infer<typeof WebhookAutoRoute>;

export const WebhookRouteSource = z.enum(['git-history', 'history', 'jira-dev-info', 'fleet']);
export type WebhookRouteSource = z.infer<typeof WebhookRouteSource>;

export const WebhookRouteConfidence = z.enum(['unambiguous', 'ambiguous']);
export type WebhookRouteConfidence = z.infer<typeof WebhookRouteConfidence>;

export const WebhookRouteCacheEntry = z.object({
  webhookId: z.string(),
  routeKey: z.string(),
  hostId: z.string().nullable(),
  cwd: z.string(),
  workspaceLabel: z.string(),
  source: WebhookRouteSource,
  confidence: WebhookRouteConfidence,
  evidence: z.string(),
  detectedAt: z.number().int(),
  confirmedAt: z.number().int().nullable(),
  confirmedBy: z.string().nullable(),
  dismissedAt: z.number().int().nullable().optional(),
});
export type WebhookRouteCacheEntry = z.infer<typeof WebhookRouteCacheEntry>;

/**
 * Validated Jira project key: uppercase letters/digits/underscores, 1-16 chars,
 * starting with a letter.
 */
export const JIRA_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,15}$/;

/**
 * Validated Forgejo repository full name: `owner/repo`.
 * Used structurally for routing (`repoMap`), auto-route cache keys, and
 * subject keys (`owner/repo#42` or `owner/repo:workflow.yml`).
 */
export const FORGEJO_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const AcceptWebhookRouteRequest = z.object({
  routeKey: z.string().min(1).max(200).optional(),
  cwd: z.string().min(1).max(4096).optional(),
});
export type AcceptWebhookRouteRequest = z.infer<typeof AcceptWebhookRouteRequest>;

export const DismissWebhookRouteRequest = z.object({
  routeKey: z.string().min(1).max(200),
});
export type DismissWebhookRouteRequest = z.infer<typeof DismissWebhookRouteRequest>;

/**
 * More statuses than a cron run has, because most deliveries never become runs.
 *
 * `rejected` auth failed · `invalid` authentic but unusable · `duplicate` body
 * already seen · `filtered` matched no filter · `throttled` over a concurrency
 * cap or a full queue · `skipped` refused by the overlap policy, or cancelled
 * out of the queue by a human · `queued` waiting for another agent to finish in
 * the same working tree · then the run's own four, identical to `CronRunStatus`.
 *
 * `queued` is the only non-terminal status that is not also *running*: it holds
 * no session, so it counts against neither the concurrency caps nor the
 * "force-fail whatever a dead server left open" pass at boot. See
 * `QUEUED_DELIVERY` in the server's `db/index.ts` for the three predicates that
 * had to learn about it.
 */
export const WebhookDeliveryStatus = z.enum([
  'rejected',
  'invalid',
  'duplicate',
  'filtered',
  'throttled',
  'skipped',
  'queued',
  'starting',
  'running',
  'succeeded',
  'failed',
]);
export type WebhookDeliveryStatus = z.infer<typeof WebhookDeliveryStatus>;

/**
 * `retry` (PA-125) is a human re-running a stored payload from the history
 * panel. Deliveries travel over HTTP only and the browser does not schema-parse
 * them, so the new value needed no `PROTOCOL_VERSION` bump.
 */
export const WebhookDeliveryTrigger = z.enum(['delivery', 'test', 'retry']);
export type WebhookDeliveryTrigger = z.infer<typeof WebhookDeliveryTrigger>;

/** `skipped` is what a `test` delivery records: authentic by construction. */
export const WebhookSignatureState = z.enum(['valid', 'invalid', 'missing', 'skipped']);
export type WebhookSignatureState = z.infer<typeof WebhookSignatureState>;

/**
 * The URL segment. Lowercase, 1–64 chars, no leading or trailing hyphen.
 *
 * Exported so the editor validates exactly what the route accepts — the same
 * argument that keeps the cron solver in this package. No dots (avoids
 * extension sniffing), no underscores (visually ambiguous in a URL), and
 * uppercase is *rejected* rather than silently lowercased, so the URL you typed
 * is the URL you got.
 */
export const WEBHOOK_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/**
 * Slugs that would collide with a UI route or a future endpoint under the same
 * namespace. Small, and free to keep.
 */
export const WEBHOOK_RESERVED_SLUGS: readonly string[] = [
  'new',
  'edit',
  'test',
  'preview',
  'health',
  'api',
  'hooks',
  'webhooks',
  'deliveries',
  'secret',
];

const Name = z.string().min(1).max(64);

/**
 * PA-197: default window (seconds) after a webhook run for an issue settles
 * during which events from a listed `excludeActors` agent account on that same
 * issue are still dropped as self-echoes, covering Jira's delivery latency for
 * comments posted near the end of a turn.
 */
export const DEFAULT_ECHO_GRACE_SECONDS = 120;

/** Upper bound for `JiraWebhookFilter.echoGraceSeconds` (1 hour). */
export const MAX_ECHO_GRACE_SECONDS = 3600;

/**
 * Which deliveries actually run.
 *
 * Every field means "no constraint" when absent or empty, which is the footgun
 * of the whole feature — an empty filter starts an agent for every issue event
 * in every project the Jira user can see. The editor says so out loud.
 *
 * Semantics: OR within a category, AND across categories. Names compare
 * case-insensitively; project keys are upper-cased on both sides. `excludeActors`
 * is the one category that runs the other way — see its own doc comment.
 *
 * `changedFields` deliberately does **not** match `jira:issue_created`, which
 * carries no changelog. "Notify me when status changes" firing on creation is
 * the classic surprise, so the non-match is the documented behaviour rather
 * than a special case.
 *
 * No `.default()` on `labelMode` or `echoGraceSeconds`: this schema is reached
 * through `.partial()` for updates, and `.partial()` does not strip a default
 * — it would silently reset the field on any PATCH that omitted it.
 */
export const JiraWebhookFilter = z.object({
  events: z.array(z.string().min(1).max(64)).max(20).optional(),
  projectKeys: z.array(z.string().min(1).max(32)).max(50).optional(),
  issueTypes: z.array(Name).max(30).optional(),
  changedFields: z.array(Name).max(30).optional(),
  /**
   * Compared against the issue's assignee display name, case-insensitively.
   * Matched the same way `labels`/`issueTypes` are — free text, not an
   * account id — because the filter has no Jira credentials of its own to
   * resolve a name to one. An unassigned issue never matches a non-empty
   * list; there is deliberately no separate "(unassigned)" sentinel value to
   * type, since an assignee list is opt-in and empty already means "anyone,
   * including nobody".
   */
  assignees: z.array(Name).max(30).optional(),
  /**
   * The cheapest real control this feature has. "Only run when the issue is
   * labelled `agent-ready`" narrows the trigger population from "anyone who can
   * comment on a ticket" to "anyone who can set a label on this project" — in
   * most Jira instances a dramatically smaller and more trusted set.
   */
  labels: z.array(Name).max(30).optional(),
  labelMode: z.enum(['any', 'all']).optional(),
  /**
   * Shared agent/bot Jira account names whose **self-echoes** should be
   * dropped (PA-197).
   *
   * Originally an unconditional block-list to stop a webhook run that comments
   * on its own issue from re-triggering itself. That also dropped legitimate
   * events posted by the same shared bot account from a *different*,
   * human-started session (e.g. a review comment on an already-settled issue).
   * Now an event from a listed actor on issue X is blocked only when a webhook
   * delivery for X (across *any* webhook on this server) is currently open
   * (running or parked on an approval) or settled within `echoGraceSeconds`
   * (default `DEFAULT_ECHO_GRACE_SECONDS`, 120 s). Outside that echo window
   * the event proceeds through the rest of the filter — keeping `labels`
   * (e.g. `agent-ready`) intact as the fail-safe.
   *
   * Matched case-insensitively against all candidate actor identifiers
   * (`displayName`, username, key, email, `accountId`), like every other name
   * field; a `null` actor (a payload shape that omits `user` and `comment`) is
   * never treated as a listed actor.
   */
  excludeActors: z.array(Name).max(30).optional(),
  /**
   * PA-197: how many seconds after a webhook run for an issue settles that
   * events from an `excludeActors` account on that same issue are still
   * blocked as echoes (covering Jira delivery latency for comments posted near
   * turn end). Absent means `DEFAULT_ECHO_GRACE_SECONDS` (120 s); `0` blocks
   * only while a delivery for the issue is open.
   */
  echoGraceSeconds: z.number().int().min(0).max(MAX_ECHO_GRACE_SECONDS).optional(),
});
export type JiraWebhookFilter = z.infer<typeof JiraWebhookFilter>;

/**
 * One row of "issues in this Jira project go to this directory".
 *
 * Deliberately just a directory: agent, worktree mode, model and effort stay
 * the webhook's single configured values no matter which row matched — a
 * per-project override of *those* would make one webhook behave like several
 * independent ones with no independent history, secret or cap. `cwd` is
 * validated through workspace containment at the route, exactly like the
 * webhook's own top-level `cwd`.
 */
export const JiraProjectMapEntry = z.object({
  projectKey: z.string().min(1).max(32),
  cwd: z.string().min(1).max(4096),
  /**
   * PA-171: run this project on *another* agent server, by its Hub host id.
   * Absent means this server, so every row written before the field existed is
   * unchanged. A remote `cwd` is not containment-checked here — this server
   * cannot see that machine's folders — but re-resolved by the target's own
   * `start_session` against its own workspace folders, which refuses anything
   * outside them.
   */
  hostId: HubHostId.optional(),
});
export type JiraProjectMapEntry = z.infer<typeof JiraProjectMapEntry>;

/**
 * One row pairing an issue type with a specific prompt template.
 *
 * `issueType` can be "All type" / "*" (fallback rule) or a specific Jira issue
 * type name like "Bug", "Story", "Task", "Incident", etc.
 */
export const JiraPromptTemplateMapEntry = z.object({
  issueType: z.string().min(1).max(64),
  promptTemplate: z.string().min(1).max(LIMITS.maxInputChars),
});
export type JiraPromptTemplateMapEntry = z.infer<typeof JiraPromptTemplateMapEntry>;

/** PA-198: Default Jira label that enables review-loop orchestration on an approved ticket. */
export const DEFAULT_REVIEW_LOOP_TRIGGER_LABEL = 'ai-review';
/** PA-198: Default server-enforced maximum review rounds per loop. */
export const DEFAULT_REVIEW_LOOP_MAX_ROUNDS = 3;
/** PA-198: Upper bound for `JiraReviewLoopConfig.maxRounds`. */
export const MAX_REVIEW_LOOP_MAX_ROUNDS = 10;

/**
 * PA-198: One ordered reviewer candidate for a Jira webhook's review loop.
 * The server picks the first entry whose inferred model family differs from
 * the worker's, falling back to the first entry with a bold warning if none
 * differs.
 */
export const ReviewLoopReviewerEntry = z.object({
  agent: z.string().min(1).max(64),
  model: z.string().min(1).max(200).nullable().optional(),
});
export type ReviewLoopReviewerEntry = z.infer<typeof ReviewLoopReviewerEntry>;

/**
 * PA-198: Single-ticket coding → review → rework orchestration configuration on
 * a Jira webhook.
 *
 * Engages only when `enabled` is true AND a Jira delivery carries the trigger
 * label (default `ai-review`), `agent-ready`, and implementation approval
 * (`approve`/`approved`/`approval` label or approving comment). Without the
 * trigger label or before approval, delivery behaviour is unchanged.
 */
export const JiraReviewLoopConfig = z.object({
  enabled: z.boolean().default(false),
  /** Trigger label required alongside `agent-ready` and approval. Default `ai-review`. */
  triggerLabel: z.string().min(1).max(64).default(DEFAULT_REVIEW_LOOP_TRIGGER_LABEL),
  /** Pocket Agent workspace id (or `pocket:<workspaceId>`) that orchestrates the loop. */
  orchestratorAgent: z.string().min(1).max(128).nullable().optional(),
  /** Optional planner model id (`planner_models.id`) for the orchestrator Pocket Agent. */
  orchestratorModel: z.string().min(1).max(200).nullable().optional(),
  /** Default worker coding-agent id when no `agent:` label is on the ticket. */
  defaultWorkerAgent: z.string().min(1).max(64).nullable().optional(),
  /** Default worker model when no `model:` label is on the ticket. */
  defaultWorkerModel: z.string().min(1).max(200).nullable().optional(),
  /** Ordered list of reviewer coding agents (first different model family wins). */
  reviewers: z.array(ReviewLoopReviewerEntry).max(10).default([]),
  /** Server-enforced cap on review rounds per loop (default 3). */
  maxRounds: z
    .number()
    .int()
    .min(1)
    .max(MAX_REVIEW_LOOP_MAX_ROUNDS)
    .default(DEFAULT_REVIEW_LOOP_MAX_ROUNDS),
  /**
   * Explicit opt-in for workers and reviewers spawned by the orchestrator to
   * inherit the webhook's `skipPermissions` setting. Off by default; effective
   * only when both this AND the webhook's `skipPermissions` are enabled.
   */
  workersInheritSkipPermissions: z.boolean().default(false),
  /**
   * Optional operator-designated MCP registry id for Jira tool calls inside
   * review-loop orchestration chats. When set, mutating Jira MCP calls are
   * accepted only from this registry (and strictly from the comment /
   * transition / label-update allowlist).
   */
  jiraMcpRegistryId: z.string().trim().min(1).max(128).nullable().optional(),
  /** Optional custom orchestrator prompt template (defaults to `JIRA_PROMPT_TEMPLATE_ORCHESTRATOR`). */
  orchestratorPromptTemplate: z.string().min(1).max(LIMITS.maxInputChars).nullable().optional(),
  /** Optional custom reviewer prompt template (defaults to `JIRA_PROMPT_TEMPLATE_REVIEW`). */
  reviewPromptTemplate: z.string().min(1).max(LIMITS.maxInputChars).nullable().optional(),
});
export type JiraReviewLoopConfig = z.infer<typeof JiraReviewLoopConfig>;

/** PA-198: Lifecycle state of one ticket's review loop in `review_loops`. */
export const ReviewLoopState = z.enum([
  'running',
  'awaiting_worker',
  'awaiting_reviewer',
  'completed',
  'max_rounds_reached',
  'reviewer_modified_tree',
  'failed',
]);
export type ReviewLoopState = z.infer<typeof ReviewLoopState>;

/** PA-198: Read-only snapshot returned by the orchestrator's `get_review_loop` tool. */
export const ReviewLoopLedger = z.object({
  id: z.string(),
  webhookId: z.string(),
  issueKey: z.string(),
  orchestratorChatId: z.string(),
  worktreeCwd: z.string(),
  workerSessionId: z.string().nullable(),
  workerAgentSessionId: z.string().nullable(),
  workerAgent: z.string(),
  workerModel: z.string().nullable(),
  workerFamily: z.string(),
  reviewerSessionId: z.string().nullable(),
  reviewerAgent: z.string().nullable(),
  reviewerModel: z.string().nullable(),
  round: z.number().int(),
  maxRounds: z.number().int(),
  remainingRounds: z.number().int(),
  actionsUsed: z.number().int(),
  maxActions: z.number().int(),
  state: ReviewLoopState,
  lastReviewerFamily: z.string().nullable(),
  lastReviewVerdict: z.enum(['approved', 'changes_requested']).nullable().optional(),
  workersSkipPermissions: z.boolean(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
});
export type ReviewLoopLedger = z.infer<typeof ReviewLoopLedger>;

/** PA-200: Default Jira field id linking child tickets to an Epic. */
/** PA-200: Default Jira field id linking children to an epic (works on both Server/DC and Cloud via `"Epic Link" = KEY OR parent = KEY`). */
export const DEFAULT_EPIC_LINK_FIELD_ID = 'Epic Link';
/** PA-200: Validated Jira epic-link field identifier (`Epic Link`, `parent`, or `customfield_<digits>`). */
export const EPIC_LINK_FIELD_ID_RE = /^(?:Epic Link|parent|customfield_\d+)$/;
/** PA-200: Maximum child tickets tracked in a single epic orchestration ledger. */
export const MAX_EPIC_ORCHESTRATION_CHILDREN = 50;

/**
 * PA-200: Epic orchestration mode configuration on a Jira webhook, applied to
 * the `Epic` issue type once it carries `agent-ready` and implementation
 * approval. Before approval, the webhook's normal Epic planning template runs
 * unchanged.
 */
export const JiraEpicOrchestrationConfig = z.object({
  enabled: z.boolean().default(false),
  /** Label on the epic that enables the epic-wide review loop. Default `ai-review`. */
  reviewTriggerLabel: z.string().min(1).max(64).default(DEFAULT_REVIEW_LOOP_TRIGGER_LABEL),
  /** Pocket Agent workspace id (or `pocket:<workspaceId>`) that orchestrates the epic. */
  orchestratorAgent: z.string().min(1).max(128).nullable().optional(),
  /** Optional planner model id (`planner_models.id`) for the orchestrator Pocket Agent. */
  orchestratorModel: z.string().min(1).max(200).nullable().optional(),
  /** Default worker coding-agent id when a child specifies no label/description override. */
  defaultWorkerAgent: z.string().min(1).max(64).nullable().optional(),
  /** Default worker model when a child specifies no label/description override. */
  defaultWorkerModel: z.string().min(1).max(200).nullable().optional(),
  /** Ordered list of epic-wide reviewer coding agents (first different model family wins). */
  reviewers: z.array(ReviewLoopReviewerEntry).max(10).default([]),
  /** Server-enforced cap on epic-wide review rounds (default 3). */
  maxRounds: z
    .number()
    .int()
    .min(1)
    .max(MAX_REVIEW_LOOP_MAX_ROUNDS)
    .default(DEFAULT_REVIEW_LOOP_MAX_ROUNDS),
  /**
   * Explicit opt-in for child workers to inherit the webhook's
   * `skipPermissions` setting. Off by default; effective only when both this
   * AND the webhook's `skipPermissions` are enabled.
   */
  workersInheritSkipPermissions: z.boolean().default(false),
  /**
   * Optional operator-designated MCP registry id for Jira tool calls inside
   * epic orchestration chats (and server-side Jira child prefetch). When set,
   * mutating Jira MCP calls are accepted only from this registry and strictly
   * from the comment / transition / label-update allowlist.
   */
  jiraMcpRegistryId: z.string().trim().min(1).max(128).nullable().optional(),
  /**
   * Jira field id linking children to the epic (default `parent`; on Jira Data
   * Center instances such as jira.local it is e.g. `customfield_10108`).
   */
  epicLinkFieldId: z
    .string()
    .min(1)
    .max(64)
    .regex(EPIC_LINK_FIELD_ID_RE, {
      message: 'Use "Epic Link", "parent", or "customfield_<digits>" (e.g. customfield_10108).',
    })
    .default(DEFAULT_EPIC_LINK_FIELD_ID),
  /** Optional custom epic orchestrator prompt template. */
  orchestratorPromptTemplate: z.string().min(1).max(LIMITS.maxInputChars).nullable().optional(),
  /** Optional custom epic-wide review prompt template. */
  reviewPromptTemplate: z.string().min(1).max(LIMITS.maxInputChars).nullable().optional(),
});
export type JiraEpicOrchestrationConfig = z.infer<typeof JiraEpicOrchestrationConfig>;

/** PA-200: Lifecycle state of an epic orchestration run in `epic_orchestrations`. */
export const EpicOrchestrationState = z.enum([
  'planning',
  'running',
  'awaiting_worker',
  'awaiting_reviewer',
  'completed',
  'max_rounds_reached',
  'reviewer_modified_tree',
  'failed',
]);
export type EpicOrchestrationState = z.infer<typeof EpicOrchestrationState>;

/** PA-200: Lifecycle state of one child ticket in `epic_orchestration_children`. */
export const EpicChildState = z.enum([
  'pending',
  'skipped_done',
  'skipped_agent_ready',
  'in_progress',
  'awaiting_worker',
  'in_review',
  'needs_changes',
  'complete',
  'blocked',
  'failed',
]);
export type EpicChildState = z.infer<typeof EpicChildState>;

/** PA-200: Per-child verdict assigned by the epic-wide reviewer. */
export const EpicChildVerdict = z.enum(['Complete', 'Needs changes', 'Not implemented']);
export type EpicChildVerdict = z.infer<typeof EpicChildVerdict>;

/** PA-200: Read-only per-child entry returned inside `EpicOrchestrationLedger`. */
export const EpicOrchestrationChildLedger = z.object({
  childKey: z.string(),
  ordinal: z.number().int(),
  summary: z.string().nullable(),
  dependsOn: z.array(z.string()),
  labels: z.array(z.string()),
  hasAgentReady: z.boolean(),
  state: EpicChildState,
  workerSessionId: z.string().nullable(),
  workerAgentSessionId: z.string().nullable(),
  workerAgent: z.string().nullable(),
  workerModel: z.string().nullable(),
  lastVerdict: EpicChildVerdict.nullable(),
  commits: z.array(z.string()),
  pendingApproval: z.boolean().optional(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type EpicOrchestrationChildLedger = z.infer<typeof EpicOrchestrationChildLedger>;

/** PA-200: Read-only snapshot returned by the orchestrator's `get_epic_ledger` tool. */
export const EpicOrchestrationLedger = z.object({
  id: z.string(),
  webhookId: z.string(),
  epicKey: z.string(),
  orchestratorChatId: z.string(),
  worktreeCwd: z.string(),
  branchName: z.string(),
  reviewEnabled: z.boolean(),
  epicLinkFieldId: z.string(),
  defaultWorkerAgent: z.string(),
  defaultWorkerModel: z.string().nullable(),
  reviewerSessionId: z.string().nullable(),
  reviewerAgent: z.string().nullable(),
  reviewerModel: z.string().nullable(),
  round: z.number().int(),
  maxRounds: z.number().int(),
  remainingRounds: z.number().int(),
  actionsUsed: z.number().int(),
  maxActions: z.number().int(),
  state: EpicOrchestrationState,
  activeChildKey: z.string().nullable(),
  lastReviewerFamily: z.string().nullable(),
  lastReviewVerdict: z.enum(['approved', 'changes_requested']).nullable().optional(),
  planLocked: z.boolean().optional(),
  jiraVerified: z.boolean().optional(),
  prefetchMode: z.enum(['verified', 'unverified', 'empty']).nullable().optional(),
  prefetchNote: z.string().nullable().optional(),
  workersSkipPermissions: z.boolean(),
  error: z.string().nullable(),
  children: z.array(EpicOrchestrationChildLedger),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
});
export type EpicOrchestrationLedger = z.infer<typeof EpicOrchestrationLedger>;

/**
 * Which Bamboo build deliveries actually run — same philosophy as
 * `JiraWebhookFilter`: every field means "no constraint" when absent or
 * empty, OR within a category, AND across categories. `planKeys` compare
 * case-insensitively, upper-cased on both sides, like Jira's `projectKeys`.
 *
 * `excludeTriggerReasons` mirrors `excludeActors` — a block-list rather than
 * an allow-list — for the same loop-prevention reason: an agent that pushes a
 * fix can retrigger the very plan that started it.
 */
export const BambooWebhookFilter = z.object({
  planKeys: z.array(z.string().min(1).max(32)).max(50).optional(),
  buildStates: z.array(z.enum(['Successful', 'Failed', 'Unknown'])).max(3).optional(),
  notificationTypes: z.array(z.string().min(1).max(64)).max(20).optional(),
  excludeTriggerReasons: z.array(Name).max(30).optional(),
});
export type BambooWebhookFilter = z.infer<typeof BambooWebhookFilter>;

/**
 * One row of "builds of this plan go to this directory" — the Bamboo
 * equivalent of `JiraProjectMapEntry`, keyed on plan key instead of project
 * key for the same reason: a plan key is the one field Bamboo always sends
 * that identifies where the code being built actually lives.
 */
export const BambooPlanMapEntry = z.object({
  planKey: z.string().min(1).max(32),
  cwd: z.string().min(1).max(4096),
  /** PA-171: as `JiraProjectMapEntry.hostId`. */
  hostId: HubHostId.optional(),
});
export type BambooPlanMapEntry = z.infer<typeof BambooPlanMapEntry>;

/**
 * One row pairing a build state with a specific prompt template.
 *
 * `buildState` can be "All states" / "*" (fallback rule) or a specific value
 * (`Successful`, `Failed`, `Unknown`) — the Bamboo equivalent of
 * `JiraPromptTemplateMapEntry.issueType`.
 */
export const BambooPromptTemplateMapEntry = z.object({
  buildState: z.string().min(1).max(64),
  promptTemplate: z.string().min(1).max(LIMITS.maxInputChars),
});
export type BambooPromptTemplateMapEntry = z.infer<typeof BambooPromptTemplateMapEntry>;

/** PA-301: Default maximum consecutive auto-routed CI failure dispatches per pushing session/branch. */
export const DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS = 2;
/** PA-301: Bounds for `CiPushSessionRoutingConfig.maxAutoFixAttempts`. */
export const MIN_PUSH_ROUTING_MAX_ATTEMPTS = 1;
export const MAX_PUSH_ROUTING_MAX_ATTEMPTS = 5;
/** PA-301: Default maximum age (minutes) of an attributed push eligible for CI failure routing. */
export const DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES = 60;
/** PA-301: Bounds for `CiPushSessionRoutingConfig.maxPushAgeMinutes`. */
export const MIN_PUSH_ROUTING_MAX_AGE_MINUTES = 5;
export const MAX_PUSH_ROUTING_MAX_AGE_MINUTES = 1440;

/**
 * PA-301: What to do when the attributed pushing coding session is busy mid-turn
 * (or inside PA-199's boot-resume gate) when a failed CI webhook arrives.
 */
export const CiPushSessionRoutingWhenBusy = z.enum(['queue', 'fallback']);
export type CiPushSessionRoutingWhenBusy = z.infer<typeof CiPushSessionRoutingWhenBusy>;

/**
 * PA-301: Opt-in hybrid routing config for `forgejo-actions` and `bamboo`
 * webhooks. When enabled, failed builds matching an attributed agent push in
 * `ci_watches` are routed back to the pushing structured coding session if all
 * safety/freshness guardrails pass; otherwise the delivery falls back cleanly
 * to the webhook's normal session creation/reuse path.
 */
export const CiPushSessionRoutingConfig = z.object({
  /** Opt-in: route failed builds back to the coding session that pushed the commit. */
  enabled: z.boolean().default(false),
  /** Maximum consecutive automated failure dispatches to the same pushing session/branch (1–5). */
  maxAutoFixAttempts: z
    .number()
    .int()
    .min(MIN_PUSH_ROUTING_MAX_ATTEMPTS)
    .max(MAX_PUSH_ROUTING_MAX_ATTEMPTS)
    .default(DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS),
  /** Ignore push attributions older than this window (minutes, 5–1440). */
  maxPushAgeMinutes: z
    .number()
    .int()
    .min(MIN_PUSH_ROUTING_MAX_AGE_MINUTES)
    .max(MAX_PUSH_ROUTING_MAX_AGE_MINUTES)
    .default(DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES),
  /** Best-effort: fetch the failing job/step log tail via configured CI connection and embed it in a nonce fence. */
  attachFailureLogs: z.boolean().default(true),
  /** When the pushing session is busy mid-turn: 'queue' (wait on RunQueue) or 'fallback' (normal webhook session). */
  whenBusy: CiPushSessionRoutingWhenBusy.default('fallback'),
});
export type CiPushSessionRoutingConfig = z.infer<typeof CiPushSessionRoutingConfig>;

/**
 * Normalized build states for Forgejo Actions webhooks (Forgejo 15.0.12+).
 * `Recovered` corresponds to Forgejo's native `action_run_recover` event (first
 * successful build after a failure), or a promoted first-green `action_run_success`
 * following a failed delivery for the same workflow.
 */
export const ForgejoActionsBuildState = z.enum([
  'Failed',
  'Recovered',
  'Successful',
  'Cancelled',
  'Unknown',
]);
export type ForgejoActionsBuildState = z.infer<typeof ForgejoActionsBuildState>;

/**
 * Which Forgejo Actions build deliveries actually run — modeled after
 * `BambooWebhookFilter`: empty/absent means no constraint, OR within a
 * category, AND across categories.
 */
export const ForgejoActionsWebhookFilter = z.object({
  repositories: z.array(z.string().min(1).max(200)).max(50).optional(),
  workflows: z.array(z.string().min(1).max(200)).max(30).optional(),
  branches: z.array(z.string().min(1).max(200)).max(30).optional(),
  buildStates: z.array(ForgejoActionsBuildState).max(5).optional(),
  excludeActors: z.array(Name).max(30).optional(),
});
export type ForgejoActionsWebhookFilter = z.infer<typeof ForgejoActionsWebhookFilter>;

/**
 * One row of "events for this Forgejo repository (`owner/repo`) go to this
 * directory" — shared by `forgejo-actions` and `forgejo-issue`.
 */
export const ForgejoRepoMapEntry = z.object({
  repo: z.string().min(1).max(200),
  cwd: z.string().min(1).max(4096),
  /** PA-171: as `JiraProjectMapEntry.hostId`. */
  hostId: HubHostId.optional(),
});
export type ForgejoRepoMapEntry = z.infer<typeof ForgejoRepoMapEntry>;

/**
 * One row pairing a Forgejo Actions build state (`Failed`, `Recovered`,
 * `Successful`, `Cancelled`, or `*` / `All states`) with a prompt template.
 */
export const ForgejoActionsPromptTemplateMapEntry = z.object({
  buildState: z.string().min(1).max(64),
  promptTemplate: z.string().min(1).max(LIMITS.maxInputChars),
});
export type ForgejoActionsPromptTemplateMapEntry = z.infer<
  typeof ForgejoActionsPromptTemplateMapEntry
>;

/**
 * Which Forgejo issue deliveries actually run — modeled after
 * `JiraWebhookFilter`, including PA-197 self-echo suppression.
 */
export const ForgejoIssueWebhookFilter = z.object({
  events: z.array(z.string().min(1).max(64)).max(20).optional(),
  repositories: z.array(z.string().min(1).max(200)).max(50).optional(),
  labels: z.array(Name).max(30).optional(),
  labelMode: z.enum(['any', 'all']).optional(),
  assignees: z.array(Name).max(30).optional(),
  states: z.array(z.enum(['open', 'closed'])).max(2).optional(),
  excludeActors: z.array(Name).max(30).optional(),
  echoGraceSeconds: z.number().int().min(0).max(MAX_ECHO_GRACE_SECONDS).optional(),
  /**
   * Forgejo emits `issue_comment` for Pull Request conversation comments too.
   * Excluded by default so PR discussions do not trigger an issue webhook.
   */
  includePullRequestComments: z.boolean().optional(),
});
export type ForgejoIssueWebhookFilter = z.infer<typeof ForgejoIssueWebhookFilter>;

/**
 * One row pairing a Forgejo issue label (e.g. `bug`, `enhancement`, `feature`,
 * `task`, or `*` / `All labels`) with a prompt template.
 */
export const ForgejoIssuePromptTemplateMapEntry = z.object({
  label: z.string().min(1).max(64),
  promptTemplate: z.string().min(1).max(LIMITS.maxInputChars),
});
export type ForgejoIssuePromptTemplateMapEntry = z.infer<
  typeof ForgejoIssuePromptTemplateMapEntry
>;

/**
 * Discriminated on `type` so a second provider is purely additive.
 *
 * A discriminated union cannot be `.partial()`-ed, so a PATCH replaces `config`
 * wholesale rather than merging into it. That is the better semantic anyway: a
 * half-updated filter is more surprising than one the client re-sends complete.
 *
 * `projectMap` defaults to `[]`, meaning "no routing configured" — every
 * delivery runs in the webhook's own `cwd`, exactly as before this field
 * existed. Once it is non-empty, a delivery for a project key that is not in
 * it is filtered rather than falling back to `cwd`: routing by project and
 * "one of these projects wasn't set up yet" are different situations, and
 * silently running the wrong project in the wrong checkout is worse than
 * declining and saying which project had no mapping. Uniqueness of
 * `projectKey` across rows is checked in the route, not here — this schema
 * intentionally carries no `.refine()`, for the same two reasons
 * `WebhookFields` below gives.
 *
 * `promptTemplateMap` defaults to `[]`. When populated, incoming issues match
 * against mapped issue types before falling back to "All type" / top-level template.
 */
export const WebhookConfig = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('jira'),
    filter: JiraWebhookFilter,
    projectMap: z.array(JiraProjectMapEntry).max(50).default([]),
    promptTemplateMap: z.array(JiraPromptTemplateMapEntry).max(50).default([]),
    reviewLoop: JiraReviewLoopConfig.optional(),
    epicOrchestration: JiraEpicOrchestrationConfig.optional(),
  }),
  /**
   * `planMap`/`promptTemplateMap` follow `projectMap`'s rule exactly: empty
   * means "no routing, everything runs in the webhook's own `cwd`"; once
   * non-empty, an unmapped plan is filtered rather than falling back, because
   * "unrouted" and "nobody set this plan up yet" are different situations.
   */
  z.object({
    type: z.literal('bamboo'),
    filter: BambooWebhookFilter,
    planMap: z.array(BambooPlanMapEntry).max(50).default([]),
    promptTemplateMap: z.array(BambooPromptTemplateMapEntry).max(50).default([]),
    pushSessionRouting: CiPushSessionRoutingConfig.optional(),
  }),
  z.object({
    type: z.literal('forgejo-actions'),
    filter: ForgejoActionsWebhookFilter,
    repoMap: z.array(ForgejoRepoMapEntry).max(50).default([]),
    promptTemplateMap: z.array(ForgejoActionsPromptTemplateMapEntry).max(50).default([]),
    pushSessionRouting: CiPushSessionRoutingConfig.optional(),
  }),
  z.object({
    type: z.literal('forgejo-issue'),
    filter: ForgejoIssueWebhookFilter,
    repoMap: z.array(ForgejoRepoMapEntry).max(50).default([]),
    promptTemplateMap: z.array(ForgejoIssuePromptTemplateMapEntry).max(50).default([]),
  }),
]);
export type WebhookConfig = z.infer<typeof WebhookConfig>;

/**
 * Every editable field, with no `.default()` and no refinement.
 *
 * The same split — and the same two Zod traps — that `cron.ts` documents:
 * `.refine()` returns a `ZodEffects` with no `.partial()`, and `.partial()`
 * applies defaults rather than removing them, so a PATCH omitting a key would
 * reset it. Defaults therefore live only on `CreateWebhookRequest`.
 *
 * This schema goes further than cron's and uses **no `.refine()` at all**, so
 * both traps are avoided outright and `UpdateWebhookRequest` is a plain
 * `.partial()`. The two cross-field rules live in the route instead, where they
 * can say something useful: slug uniqueness and reserved names need the
 * database, and "this agent has no structured transport" needs the registry.
 *
 * Note what is absent. No `transport`: a webhook run is always structured, for
 * the same reason a cron run is — nobody is there to type at a terminal. No
 * `cols`/`rows`. No `secret` or `token`: the server generates both, because a
 * client-chosen webhook secret is a weak secret.
 */
const WebhookFields = z
  .object({
    name: z.string().min(1).max(128),
    /** Omitted on create means "derive one from the name". */
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(WEBHOOK_SLUG_RE, {
        message: 'Use 1–64 lowercase letters, digits and hyphens, not starting or ending with a hyphen.',
      }),
    enabled: z.boolean(),
    config: WebhookConfig,
    authMode: WebhookAuthMode,
    cwd: z.string().min(1).max(4096),
    /**
     * PA-171: the host the top-level `cwd` (the fallback when no map row
     * matches) lives on. `null` means this server. Nullable rather than
     * optional so a PATCH can move the target back to local.
     */
    hostId: HubHostId.nullable(),
    /**
     * A coding-agent id from the server's `AgentRegistry` (`claude`, `codex`,
     * …), **or** a Pocket Agent as `pocket:<plannerWorkspaceId>` — see
     * `POCKET_AGENT_ID_PREFIX` in `planner.ts` for why PA-10 widened this one
     * string instead of adding a discriminator beside it.
     *
     * Still just a bounded string here: which coding agents exist lives in the
     * registry and which Pocket Agents exist lives in `planner_workspaces`, so
     * neither is expressible in a schema. Both are checked in the route.
     */
    agent: z.string().min(1).max(64),
    worktreeMode: CronWorktreeMode,
    /**
     * Nullable, not merely optional: absence in a PATCH means "leave it alone",
     * so without an explicit `null` a model could never be cleared once set.
     */
    model: z.string().min(1).max(200).nullable(),
    effort: EffortLevel.nullable(),
    skipPermissions: z.boolean(),
    autoSelectAgentModel: z.boolean(),
    promptTemplate: z.string().min(1).max(LIMITS.maxInputChars),
    conversationMode: WebhookConversationMode,
    overlapPolicy: WebhookOverlapPolicy,
    directoryPolicy: WebhookDirectoryPolicy,
    autoRoute: WebhookAutoRoute,
    /**
     * PA-39: let a single delivery override `directoryPolicy` to `allow` by
     * carrying the bare Jira label `skip-queue` (`JIRA_SKIP_QUEUE_LABEL`).
     *
     * Off by default, like every other override of a safety default in this
     * file (`skipPermissions`, `directoryPolicy` itself) — a label any project
     * member (or, on a Service Desk project, an anonymous customer) can attach
     * must not silently change delivery behaviour until an operator opts a
     * specific webhook into honouring it. Jira-only: `BambooEventFacts` has no
     * `labels` field, so the editor hides this for a Bamboo webhook and the
     * server ignores it for one regardless of how it is stored.
     */
    skipQueueLabelEnabled: z.boolean(),
    /**
     * The Jira display name this webhook's own comments are posted under —
     * the account behind whatever Jira credential actually posts them. Used
     * only to assemble `{{comment.body}}` (`assembleCommentThread` in
     * `webhook-template.ts`): a comment whose author matches this is the
     * agent's own past words and is shown as a short preview rather than in
     * full, so a multi-round thread stays readable without an agent needing
     * a separate MCP call just to see what is already in the ticket.
     *
     * Blank means "unknown" — the safe default, since nothing gets trimmed
     * rather than guessing wrong and hiding text a human wrote. Jira-only,
     * exactly like `skipQueueLabelEnabled`: the editor hides this for a
     * Bamboo webhook (which has no comment concept at all) and the server
     * ignores it for one regardless of how it is stored.
     */
    agentIdentity: z.string().max(200),
    /** Runs this webhook may have going at once. The global cap still applies. */
    maxConcurrent: z.number().int().min(1).max(10),
    /** Keep raw payloads for debugging. Bounded and scrubbed regardless. */
    storePayloads: z.boolean(),
  })
  .partial({
    slug: true,
    model: true,
    effort: true,
    hostId: true,
  });

export const CreateWebhookRequest = WebhookFields.extend({
  enabled: z.boolean().default(true),
  hostId: HubHostId.nullable().default(null),
  authMode: WebhookAuthMode.default('hmac'),
  worktreeMode: CronWorktreeMode.default('none'),
  conversationMode: WebhookConversationMode.default('per-delivery'),
  overlapPolicy: WebhookOverlapPolicy.default('skip'),
  directoryPolicy: WebhookDirectoryPolicy.default('queue'),
  autoRoute: WebhookAutoRoute.default('suggest'),
  maxConcurrent: z.number().int().min(1).max(10).default(2),
  storePayloads: z.boolean().default(true),
  /**
   * No `.default()` here, unlike before this field had a second provider:
   * `DEFAULT_JIRA_PROMPT_TEMPLATE` is Jira-specific, and a `.default()` cannot
   * see the sibling `config.type` to pick between it and
   * `DEFAULT_BAMBOO_PROMPT_TEMPLATE`. The route applies the type-appropriate
   * default when this is omitted, exactly like `specFrom` already resolves
   * other cross-field concerns (slug derivation, agent-transport checks) that
   * a schema alone cannot express.
   */
  promptTemplate: z.string().min(1).max(LIMITS.maxInputChars).optional(),
  /**
   * Defaults to **false**, unlike `CreateCronJobRequest.skipPermissions`.
   *
   * A scheduled job's inverted default rests on two things: nobody is awake at
   * 3am, which transfers, and the operator wrote the prompt, which does not. A
   * webhook's prompt is built partly from text an issue reporter typed — in a
   * Service Desk project, possibly an anonymous customer. Inheriting cron's
   * inversion would be exactly the quiet default flip CLAUDE.md's first
   * invariant forbids, on the one code path where the prompt is partly written
   * by a stranger.
   *
   * Turning it on is a deliberate act. When it is on the editor warns more
   * strongly than cron's does, `Webhook.skipPermissionsEnabled` is surfaced
   * persistently, and the value is copied onto every delivery row at delivery
   * time so turning it off later does not retroactively make past bypassed
   * deliveries look supervised.
   */
  skipPermissions: z.boolean().default(false),
  autoSelectAgentModel: z.boolean().default(false),
  skipQueueLabelEnabled: z.boolean().default(false),
  agentIdentity: z.string().max(200).default(''),
});
export type CreateWebhookRequest = z.infer<typeof CreateWebhookRequest>;

export const UpdateWebhookRequest = WebhookFields.partial();
export type UpdateWebhookRequest = z.infer<typeof UpdateWebhookRequest>;

/** Counts for the delivery-history header, so the noise is legible at a glance. */
export const WebhookDeliveryCounts = z.object({
  total: z.number().int(),
  ran: z.number().int(),
  filtered: z.number().int(),
  rejected: z.number().int(),
  /** Waiting on a working tree right now — work that has not happened yet. */
  queued: z.number().int(),
});
export type WebhookDeliveryCounts = z.infer<typeof WebhookDeliveryCounts>;

export const Webhook = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  enabled: z.boolean(),
  type: WebhookType,
  /**
   * The path to POST to — `/api/hooks/<slug>`, never an absolute URL.
   *
   * The server genuinely cannot know its own external origin: the bind is
   * loopback by default and `Host`/`X-Forwarded-Host` are attacker-supplied
   * claims. A server-composed URL would be a guess presented as a fact, and a
   * wrong one sends the user to debug Jira for an hour. The browser composes the
   * origin and labels which one it used.
   */
  deliveryPath: z.string(),
  authMode: WebhookAuthMode,
  /** Whether a bearer token has been generated. Never the token itself. */
  hasToken: z.boolean(),
  /** When the secret was last generated or rotated. Never the secret itself. */
  secretSetAt: z.number().int(),
  config: WebhookConfig,
  cwd: z.string(),
  workspaceLabel: z.string(),
  /** PA-171: the host the top-level `cwd` is on; `null` = this server. */
  hostId: HubHostId.nullable(),
  agent: z.string(),
  agentDisplayName: z.string(),
  worktreeMode: CronWorktreeMode,
  model: z.string().nullable(),
  /**
   * Absent means "whatever was cached for this agent"; explicit `null` means
   * "the model's own default". A read DTO has to expose all three states or a
   * PATCH cannot round-trip what it read.
   */
  effort: EffortLevel.nullable().optional(),
  skipPermissionsEnabled: z.boolean(),
  autoSelectAgentModel: z.boolean(),
  promptTemplate: z.string(),
  conversationMode: WebhookConversationMode,
  overlapPolicy: WebhookOverlapPolicy,
  directoryPolicy: WebhookDirectoryPolicy,
  autoRoute: WebhookAutoRoute,
  routeCache: z.array(WebhookRouteCacheEntry).optional(),
  skipQueueLabelEnabled: z.boolean(),
  agentIdentity: z.string(),
  maxConcurrent: z.number().int(),
  storePayloads: z.boolean(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  /**
   * Null until the first delivery arrives — and that null is load-bearing
   * information, not an empty state to hide. Nothing can prove Jira is able to
   * reach this server; a received delivery is the only evidence, so its absence
   * is what the UI shows.
   */
  lastDeliveryAt: z.number().int().nullable(),
  lastDeliveryStatus: WebhookDeliveryStatus.nullable(),
  lastError: z.string().nullable(),
  deliveryCounts: WebhookDeliveryCounts,
});
export type Webhook = z.infer<typeof Webhook>;

export const WebhookRouteDetectResponse = z.object({
  entries: z.array(WebhookRouteCacheEntry),
});
export type WebhookRouteDetectResponse = z.infer<typeof WebhookRouteDetectResponse>;

/**
 * The one response that carries the secret.
 *
 * "Shown once" is imported from password UX, where it follows from storing a
 * hash. HMAC needs the plaintext server-side, so the database holds it either
 * way and the server can always re-display it — pretending otherwise buys
 * nothing and costs the user their afternoon. So it is returned at creation and
 * from an explicit, rate-limited, logged reveal, and never from a list or get.
 */
export const WebhookCreatedResponse = z.object({
  webhook: Webhook,
  secret: z.string(),
  /** Present only when `authMode` is `'bearer'`. */
  token: z.string().optional(),
});
export type WebhookCreatedResponse = z.infer<typeof WebhookCreatedResponse>;

export const WebhookSecretResponse = z.object({
  secret: z.string(),
  token: z.string().optional(),
  secretSetAt: z.number().int(),
});
export type WebhookSecretResponse = z.infer<typeof WebhookSecretResponse>;

/** PA-171: a remote run's last reported state while its delivery is open. */
export const WebhookRemoteState = z.enum(['queued', 'running', 'awaiting_approval']);
export type WebhookRemoteState = z.infer<typeof WebhookRemoteState>;

export const WebhookDelivery = z.object({
  id: z.string(),
  webhookId: z.string().nullable(),
  webhookName: z.string(),
  agent: z.string(),
  status: WebhookDeliveryStatus,
  trigger: WebhookDeliveryTrigger,
  signatureState: WebhookSignatureState,
  event: z.string().nullable(),
  eventType: z.string().nullable(),
  issueKey: z.string().nullable(),
  projectKey: z.string().nullable(),
  actor: z.string().nullable(),
  /** Why it did not run, in words a human can act on. */
  reason: z.string().nullable(),
  /** What this delivery ran with, copied at delivery time. */
  skipPermissionsEnabled: z.boolean(),
  /**
   * PA-39: whether this delivery actually bypassed the directory queue
   * because it carried the `skip-queue` label and its webhook had opted in.
   * `false` for the overwhelming majority of deliveries — including one from
   * a webhook whose `directoryPolicy` was already `allow`, where the label
   * would have been a no-op — so this field only ever means "the label is
   * why this one ran ahead of a busy directory."
   */
  queueSkippedByLabel: z.boolean(),
  payloadBytes: z.number().int(),
  payloadTruncated: z.boolean(),
  receivedAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  finishedAt: z.number().int().nullable(),
  sessionId: z.string().nullable(),
  agentSessionId: z.string().nullable(),
  /**
   * PA-10: the Pocket Agent chat this delivery ran in, when its agent was a
   * Pocket Agent rather than a coding agent.
   *
   * Mutually exclusive with `sessionId`/`agentSessionId` in practice — a pocket
   * run creates no session at all — and it is what the delivery row links to
   * (`#/planner/<id>`), so a pocket delivery is as inspectable as a coding one.
   * Non-null is therefore also the honest client-side test for "this was a
   * pocket run", which is why the UI does not need `agent` parsed a second time.
   */
  plannerChatId: z.string().nullable(),
  cwd: z.string().nullable(),
  error: z.string().nullable(),
  /** When this delivery was parked on a working tree. Null if it never queued. */
  queuedAt: z.number().int().nullable(),
  /**
   * 1-based place in line while `status` is `queued`, else null.
   *
   * Derived from the live queue rather than stored: a position is a fact about
   * the other rows, so persisting it would mean rewriting every waiter's row
   * each time one is granted or cancelled.
   */
  queuePosition: z.number().int().nullable(),
  /** The working tree this delivery is waiting on. Null if it never queued. */
  queueKey: z.string().nullable(),
  /** PA-125: the delivery this one re-ran, when `trigger` is `retry`. */
  retryOf: z.string().nullable(),
  /**
   * PA-125: why this delivery cannot be retried, or null if it can. Computed by
   * the server's one rule (`retryProblem`) so the button's disabled state and
   * the route's 409 cannot disagree — the browser has no other way to know
   * whether a payload was stored, since the list never carries it.
   */
  retryProblem: z.string().nullable(),
  /** PA-170: unconfirmed route suggestion when this delivery was filtered for an unmapped key. */
  routeSuggestion: WebhookRouteCacheEntry.nullable().optional(),
  /**
   * PA-171: the host this delivery was dispatched to through the Hub, or null
   * for a run on this server. When set, `sessionId` / `plannerChatId` are ids
   * *on that host*, and the transcript is reached through the Hub at
   * `#/h/<remoteHostId>/s/<id>` (or `/planner/<id>`).
   */
  remoteHostId: z.string().nullable(),
  /** PA-171: `session:<id>` or `chat:<id>` on `remoteHostId`, exactly as the Hub returned it. */
  remoteRef: z.string().nullable(),
  /**
   * PA-171: what the last Hub `wait` reported while the delivery is `running`:
   * `queued` (behind another run in that host's working tree), `awaiting_approval`
   * (a human must answer on that host), or `running`. Null once settled, and
   * for a local run.
   */
  remoteState: WebhookRemoteState.nullable(),
  /** PA-301: true when this CI delivery was routed directly to the pushing coding session. */
  routedToPushingSession: z.boolean(),
  /** PA-301: `ci_watches.id` linked to this delivery when a push attribution was matched. */
  pushWatchId: z.string().nullable(),
  /**
   * PA-301: short human-readable reason why push-session routing fell back to
   * normal webhook dispatch when `pushSessionRouting.enabled` was on.
   */
  pushRoutingFallbackReason: z.string().nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

/**
 * PA-125: delivery statuses a human may re-run. A delivery that never reached
 * the run (`throttled` by a cap, `skipped` by the overlap policy) or one that
 * ran and `failed`. Not `rejected`/`invalid` (never authenticated or parsed),
 * not `filtered`/`duplicate` (they did what they should), and never anything
 * still in flight. One list, read by the route and the button alike.
 */
export const RETRYABLE_DELIVERY_STATUSES: readonly WebhookDeliveryStatus[] = [
  'failed',
  'throttled',
  'skipped',
];

/** One delivery in full, for the detail view. Payload only when it was stored. */
export const WebhookDeliveryDetail = WebhookDelivery.extend({
  payload: z.string().nullable(),
  renderedPrompt: z.string().nullable(),
});
export type WebhookDeliveryDetail = z.infer<typeof WebhookDeliveryDetail>;

export const WebhookListResponse = z.object({ webhooks: z.array(Webhook) });
export type WebhookListResponse = z.infer<typeof WebhookListResponse>;

export const WebhookDeliveryListResponse = z.object({
  deliveries: z.array(WebhookDelivery),
  counts: WebhookDeliveryCounts,
});
export type WebhookDeliveryListResponse = z.infer<typeof WebhookDeliveryListResponse>;

/**
 * A call to `/api/hooks/:slug` that matched no runnable webhook.
 *
 * `unknown_slug`: no webhook has this path at all. `disabled`: the webhook
 * exists but is turned off. The two are one indistinguishable HTTP response
 * by design — see the "unknown slug, disabled webhook and bad signature are
 * one response" invariant — this type exists purely for an operator to look
 * at server-side; it never reaches or is influenced by the caller.
 */
export const WebhookHitReason = z.enum(['unknown_slug', 'disabled']);
export type WebhookHitReason = z.infer<typeof WebhookHitReason>;

export const WebhookHit = z.object({
  id: z.string(),
  slug: z.string(),
  /** Set only for `reason: 'disabled'` — there is no webhook for the other case. */
  webhookId: z.string().nullable(),
  webhookName: z.string().nullable(),
  reason: WebhookHitReason,
  receivedAt: z.number().int(),
});
export type WebhookHit = z.infer<typeof WebhookHit>;

/**
 * One chronological feed across every webhook: real deliveries and the hits
 * that never became one, discriminated so the UI can render either without
 * a runtime type check. `webhookId`/`webhookName` are visible on both members
 * (`WebhookDelivery` already carries them), which is what lets a single list
 * answer "which webhook did this call match, or did it match none at all".
 */
export const WebhookHistoryEntry = z.discriminatedUnion('kind', [
  WebhookDelivery.extend({ kind: z.literal('delivery') }),
  WebhookHit.extend({ kind: z.literal('hit') }),
]);
export type WebhookHistoryEntry = z.infer<typeof WebhookHistoryEntry>;

export const WebhookHistoryResponse = z.object({
  entries: z.array(WebhookHistoryEntry),
});
export type WebhookHistoryResponse = z.infer<typeof WebhookHistoryResponse>;

/** Body for `POST /api/webhooks/:id/test` and `.../preview`. */
export const WebhookTestRequest = z.object({
  /** Raw JSON to run through the pipeline. Omitted uses the built-in sample. */
  payload: z.string().max(256 * 1024).optional(),
  /** Preview only: try this template instead of the saved one. */
  promptTemplate: z.string().max(LIMITS.maxInputChars).optional(),
});
export type WebhookTestRequest = z.infer<typeof WebhookTestRequest>;

export const WebhookPreviewResponse = z.object({
  prompt: z.string(),
  missing: z.array(z.string()),
  truncated: z.boolean(),
  /** Null when the sample or payload matched the filter and would have run. */
  filteredReason: z.string().nullable(),
});
export type WebhookPreviewResponse = z.infer<typeof WebhookPreviewResponse>;

/**
 * The slim shape `ProjectInfo` embeds so the home screen can show a webhook row
 * before it has ever received anything.
 *
 * Alongside `cronJobs` rather than folded into `chats`, and for a sharper
 * version of the same reason: a webhook is a spec, not a conversation, and
 * "configured but never fired" is a webhook's most likely steady state — so a
 * surface that only appeared after the first delivery would hide exactly the
 * case that needs attention.
 */
export const WebhookSummary = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  type: WebhookType,
  /** Pre-composed, e.g. `Jira issue events · ENG, PLAT` or `Bamboo · Failed · EM-EM`. */
  triggerLabel: z.string(),
  lastDeliveryAt: z.number().int().nullable(),
  lastDeliveryStatus: WebhookDeliveryStatus.nullable(),
  skipPermissionsEnabled: z.boolean(),
});
export type WebhookSummary = z.infer<typeof WebhookSummary>;
