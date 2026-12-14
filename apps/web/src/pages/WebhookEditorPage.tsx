import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentInfo,
  BambooWebhookFilter,
  CiPushSessionRoutingConfig,
  CiPushSessionRoutingWhenBusy,
  CronWorktreeMode,
  ForgejoActionsBuildState,
  ForgejoActionsWebhookFilter,
  ForgejoIssueWebhookFilter,
  JiraEpicOrchestrationConfig,
  JiraReviewLoopConfig,
  JiraWebhookFilter,
  McpRegistrySummary,
  PlannerModel,
  PlannerProvider,
  PlannerWorkspace,
  ProjectInfo,
  Webhook,
  WebhookAutoRoute,
  WebhookConversationMode,
  WebhookDirectoryPolicy,
  WebhookOverlapPolicy,
  WebhookDelivery,
  WebhookDeliveryCounts,
  WebhookRouteCacheEntry,
  WebhookRoutingState,
  WebhookType,
  WorkspaceEntry,
} from '@pocketagent/protocol';
import {
  BAMBOO_PROMPT_TEMPLATES,
  BAMBOO_TEMPLATE_VARS,
  DEFAULT_BAMBOO_PROMPT_TEMPLATE,
  DEFAULT_ECHO_GRACE_SECONDS,
  DEFAULT_EPIC_LINK_FIELD_ID,
  DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE,
  DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE,
  DEFAULT_JIRA_PROMPT_TEMPLATE,
  DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES,
  DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS,
  DEFAULT_REVIEW_LOOP_MAX_ROUNDS,
  DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
  FORGEJO_ACTIONS_PROMPT_TEMPLATES,
  FORGEJO_ACTIONS_TEMPLATE_VARS,
  FORGEJO_ISSUE_PROMPT_TEMPLATES,
  FORGEJO_ISSUE_TEMPLATE_VARS,
  JIRA_PROMPT_TEMPLATE_EPIC_ORCHESTRATOR,
  JIRA_PROMPT_TEMPLATE_EPIC_REVIEW,
  JIRA_PROMPT_TEMPLATE_ORCHESTRATOR,
  JIRA_PROMPT_TEMPLATE_REVIEW,
  JIRA_PROMPT_TEMPLATES,
  JIRA_TEMPLATE_VARS,
  MAX_ECHO_GRACE_SECONDS,
  MAX_PUSH_ROUTING_MAX_AGE_MINUTES,
  MAX_PUSH_ROUTING_MAX_ATTEMPTS,
  MAX_REVIEW_LOOP_MAX_ROUNDS,
  MIN_PUSH_ROUTING_MAX_AGE_MINUTES,
  MIN_PUSH_ROUTING_MAX_ATTEMPTS,
  WEBHOOK_SLUG_RE,
  epicOrchestrationActionBudget,
  forgejoIssuePresetForLabel,
  inferModelFamily,
  jiraPresetForIssueType,
  parsePocketAgentId,
  pocketAgentId,
  pocketAgentLabelSlug,
  reviewLoopActionBudget,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { CopyButton } from '../components/CopyButton.js';
import { Icon, type IconName } from '../components/Icon.js';
import { SecretReveal } from '../components/SecretReveal.js';
import { SelectRowNative } from '../components/SelectRowNative.js';
import { formatRelative, WebhookStatusIcon } from '../components/StatusBadge.js';
import { buildPlannerModelSelectOptions, resolvePlannerModelSelection } from '../agent/planner-models.js';
import { flattenProjects } from '../agent/search.js';
import { NumberRow, SectionCard, TextRow } from './SettingsPage.js';
import { useHostApi } from '../hosts/HostContext.js';
import type { WebhookExportData } from '@pocketagent/protocol';
import { exportToJsonFile } from '../agent/json-transfer.js';
import { useJsonImport } from '../hooks/useJsonImport.js';
import { RetryDeliveryButton, retryOutcomeMessage } from '../components/RetryDeliveryButton.js';
import {
  isRemoteHost,
  remoteCwdProblem,
  remoteDeliveryRoute,
  remoteDeliveryStateText,
  remoteDisclosure,
  remoteTargetHosts,
  routingHostLabel,
  routingHostOptions,
  serializeMapRow,
  type RemoteHostLinks,
} from '../hosts/webhook-remote.js';

interface Props {
  /** `'new'` for an unsaved webhook. */
  webhookId: string;
  onApiError: (error: unknown) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenChat: (conversationId: string) => void;
  /** PA-10: opens a Pocket Agent delivery's chat — its only transcript. */
  onOpenPlannerChat: (chatId: string) => void;
  /**
   * PA-171: how a delivery that ran on another host opens there. Absent when
   * no Hub is answering, in which case such a transcript is not reachable from
   * this page and the row says so.
   */
  remoteHosts?: RemoteHostLinks;
  onDone: () => void;
  onBack?: () => void;
}

/** Jira's own event names, as they appear in its webhook admin screen. */
const EVENT_CHOICES = [
  { value: 'jira:issue_created', label: 'created' },
  { value: 'jira:issue_updated', label: 'updated' },
  { value: 'jira:issue_deleted', label: 'deleted' },
  { value: 'comment_created', label: 'comment added' },
  { value: 'comment_updated', label: 'comment edited' },
];

/**
 * Statuses that mean "this delivery never became a run".
 *
 * `queued` is deliberately absent: a waiting delivery is going to run, so
 * hiding it behind "show the ones that did not run" would bury exactly the
 * deliveries someone is looking for when they ask why nothing has happened yet.
 */
const DID_NOT_RUN = new Set(['filtered', 'duplicate', 'throttled', 'skipped', 'rejected', 'invalid']);

/** The three build states Bamboo can report. */
const BUILD_STATE_CHOICES: readonly ('Successful' | 'Failed' | 'Unknown')[] = [
  'Failed',
  'Successful',
  'Unknown',
];

/** Build states Forgejo Actions webhooks can report (default: Failed + Recovered). */
const FORGEJO_BUILD_STATE_CHOICES: readonly ForgejoActionsBuildState[] = [
  'Failed',
  'Recovered',
  'Successful',
  'Cancelled',
];

/** Common Forgejo issue & comment events. */
const FORGEJO_ISSUE_EVENT_CHOICES = [
  { value: 'issues:opened', label: 'opened' },
  { value: 'issues:edited', label: 'edited' },
  { value: 'issues:labeled', label: 'labeled' },
  { value: 'issues:assigned', label: 'assigned' },
  { value: 'issues:reopened', label: 'reopened' },
  { value: 'issues:closed', label: 'closed' },
  { value: 'issue_comment:created', label: 'comment added' },
  { value: 'issue_comment:edited', label: 'comment edited' },
];

const FORGEJO_ISSUE_STATE_CHOICES: readonly ('open' | 'closed')[] = ['open', 'closed'];

/**
 * The recommended webhook body template for Bamboo's own admin UI — see
 * `BambooEventFacts` in `apps/server/src/webhooks/bamboo.ts` for the fields it
 * produces. Every field a string, so an empty Bamboo variable never breaks the
 * JSON. Shown verbatim in the "Set this up in Bamboo" panel, since Bamboo (unlike
 * Jira) does not POST a fixed shape — the operator has to configure this body.
 */
const BAMBOO_WEBHOOK_TEMPLATE = `{
  "notification": "\${bamboo.webhook.notification.description}",
  "timestamp": "\${bamboo.webhook.timestamp}",
  "planKey": "\${bamboo.buildKey}",
  "planName": "\${bamboo.buildPlanName}",
  "buildNumber": "\${bamboo.buildNumber}",
  "buildResultKey": "\${bamboo.buildResultKey}",
  "buildState": "\${bamboo.buildState}",
  "triggerReason": "\${bamboo.trigger.reason}",
  "triggerSentence": "\${bamboo.trigger.name.for.sentence}",
  "buildResultUrl": "\${bamboo.buildResultsUrl}",
  "startedAt": "\${bamboo.date.started}",
  "finishedAt": "\${bamboo.date.finished}"
}`;

/**
 * One editable map row. `id` is a client-only React key; `hostId` (PA-171) is
 * absent for this server, exactly as the protocol spells it.
 */
type MapRow<K extends string> = { id: string; cwd: string; hostId?: string | undefined } & Record<K, string>;

const csvToList = (raw: string): string[] =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

/**
 * The webhook editor, plus that webhook's delivery history.
 *
 * Built from `SettingsPage`'s card-and-row vocabulary for the same reason
 * `CronJobEditorPage` is: this is the same kind of "grouped settings with help
 * text", and a parallel set of look-alike classes is how a page ends up looking
 * like it wandered in from a different app.
 *
 * Explicit Save, like the cron editor — a half-typed filter must never become a
 * live trigger. One deliberate difference: on **create** this page does not
 * navigate away, because the response carries the secret and the next thing the
 * user has to do is paste it into Jira.
 */
export function WebhookEditorPage({
  webhookId,
  onApiError,
  onOpenSession,
  onOpenChat,
  onOpenPlannerChat,
  remoteHosts,
  onDone,
  onBack,
}: Props): JSX.Element {
  const api = useHostApi();
  /** Flips to the saved id after a create, without a remount. */
  const [savedId, setSavedId] = useState<string | null>(null);
  const id = savedId ?? webhookId;
  const isNew = id === 'new';

  const [agents, setAgents] = useState<AgentInfo[]>([]);
  /** PA-10: Pocket Agents, selectable in the same Agent dropdown as coding agents. */
  const [pocketAgents, setPocketAgents] = useState<PlannerWorkspace[]>([]);
  const [plannerModels, setPlannerModels] = useState<PlannerModel[]>([]);
  const [plannerProviders, setPlannerProviders] = useState<PlannerProvider[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [counts, setCounts] = useState<WebhookDeliveryCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [showNoise, setShowNoise] = useState(false);

  /** Non-null only right after a create or a reveal. */
  const [secret, setSecret] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [deliveryPath, setDeliveryPath] = useState<string | null>(null);
  const [firstDeliveryAt, setFirstDeliveryAt] = useState<number | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // ---- The form -------------------------------------------------------------
  /**
   * Fixed at creation, like the rest of a webhook's shape-defining fields
   * (changing it later would orphan the filter/map). Read-only once the
   * webhook has an id.
   */
  const [type, setType] = useState<WebhookType>('jira');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [authMode, setAuthMode] = useState<'hmac' | 'bearer'>('hmac');
  const [cwd, setCwd] = useState('');
  /** PA-171: the host the top-level `cwd` is on; null = this server. */
  const [hostId, setHostId] = useState<string | null>(null);
  /** PA-171: which hosts a target may name. Null on a server without the route, or before it answers. */
  const [routing, setRouting] = useState<WebhookRoutingState | null>(null);
  const [agent, setAgent] = useState('claude');
  const [promptTemplate, setPromptTemplate] = useState(DEFAULT_JIRA_PROMPT_TEMPLATE);
  const [worktreeMode, setWorktreeMode] = useState<CronWorktreeMode>('new-branch');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [skipPermissions, setSkipPermissions] = useState(false);
  const [autoSelectAgentModel, setAutoSelectAgentModel] = useState(false);
  const [conversationMode, setConversationMode] = useState<WebhookConversationMode>('per-delivery');
  const [overlapPolicy, setOverlapPolicy] = useState<WebhookOverlapPolicy>('skip');
  // PA-11. Defaults to `queue`, matching the server: two agents in one working
  // tree corrupt each other, and waiting loses nothing.
  const [directoryPolicy, setDirectoryPolicy] = useState<WebhookDirectoryPolicy>('queue');
  // PA-39. Off by default: a bare Jira label must not change delivery
  // behaviour until an operator opts this specific webhook in.
  const [skipQueueLabelEnabled, setSkipQueueLabelEnabled] = useState(false);
  // The Jira display name this webhook's own comments are posted under, so
  // the assembled comment thread can tell the agent's own past comments
  // from a human's. Blank means unknown — nothing gets trimmed.
  const [agentIdentity, setAgentIdentity] = useState('');
  const [autoRoute, setAutoRoute] = useState<WebhookAutoRoute>('suggest');
  const [routeCache, setRouteCache] = useState<WebhookRouteCacheEntry[]>([]);
  const [detectingRoutes, setDetectingRoutes] = useState(false);
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [storePayloads, setStorePayloads] = useState(true);

  // ---- The filter -----------------------------------------------------------
  const [events, setEvents] = useState<string[]>(['jira:issue_created']);
  const [projectKeys, setProjectKeys] = useState('');
  const [issueTypes, setIssueTypes] = useState('');
  const [assignees, setAssignees] = useState('');
  const [changedFields, setChangedFields] = useState('');
  const [labels, setLabels] = useState('');
  const [labelMode, setLabelMode] = useState<'any' | 'all'>('any');
  const [excludeActors, setExcludeActors] = useState('');
  const [echoGraceSeconds, setEchoGraceSeconds] = useState(DEFAULT_ECHO_GRACE_SECONDS);

  // ---- The Bamboo filter -----------------------------------------------------
  const [planKeys, setPlanKeys] = useState('');
  const [buildStates, setBuildStates] = useState<string[]>(['Failed']);
  const [notificationTypes, setNotificationTypes] = useState('');
  const [excludeTriggerReasons, setExcludeTriggerReasons] = useState('');

  // ---- Per-plan routing (Bamboo's equivalent of the Jira project map) --------
  const [planMap, setPlanMap] = useState<MapRow<'planKey'>[]>([]);

  // ---- Per-build-state prompt template routing (Bamboo) -----------------------
  const [bambooPromptTemplateMap, setBambooPromptTemplateMap] = useState<
    { id: string; buildState: string; promptTemplate: string }[]
  >([]);

  // ---- Forgejo Actions filter & template routing ------------------------------
  const [forgejoRepositories, setForgejoRepositories] = useState('');
  const [forgejoWorkflows, setForgejoWorkflows] = useState('');
  const [forgejoBranches, setForgejoBranches] = useState('');
  const [forgejoBuildStates, setForgejoBuildStates] = useState<ForgejoActionsBuildState[]>([
    'Failed',
    'Recovered',
  ]);
  const [forgejoExcludeActors, setForgejoExcludeActors] = useState('');
  const [forgejoActionsPromptTemplateMap, setForgejoActionsPromptTemplateMap] = useState<
    { id: string; buildState: string; promptTemplate: string }[]
  >([]);

  // ---- Forgejo Issue filter & template routing --------------------------------
  const [forgejoIssueEvents, setForgejoIssueEvents] = useState<string[]>([
    'issues:opened',
    'issues:labeled',
    'issue_comment:created',
  ]);
  const [forgejoIssueStates, setForgejoIssueStates] = useState<('open' | 'closed')[]>([]);
  const [forgejoIncludePrComments, setForgejoIncludePrComments] = useState(false);
  const [forgejoIssuePromptTemplateMap, setForgejoIssuePromptTemplateMap] = useState<
    { id: string; label: string; promptTemplate: string }[]
  >([]);

  // ---- Per-repo routing (shared by forgejo-actions & forgejo-issue) -----------
  const [repoMap, setRepoMap] = useState<MapRow<'repo'>[]>([]);

  // ---- Per-project routing ----------------------------------------------------
  // `id` is a client-only key for React's benefit; it never reaches the server.
  const [projectMap, setProjectMap] = useState<MapRow<'projectKey'>[]>([]);
  /**
   * A UI-only concept — the server only ever sees `cwd` and `config.projectMap`,
   * exactly as before. `workspace` and `auto-map` used to be able to coexist
   * (a base `cwd` *and* a project map, both always visible), which is exactly
   * what let a half-finished mapping row look plausible: it silently fell back
   * to being redundant with the base directory instead of visibly broken. This
   * makes the two mutually exclusive in the editor, and `save()` clears
   * `projectMap` outright in `workspace` mode so the two can never both reach
   * the server non-empty at once.
   */
  const [directoryMode, setDirectoryMode] = useState<'workspace' | 'auto-map'>('workspace');

  // ---- Per-issue-type prompt template routing ---------------------------------
  const [promptTemplateMap, setPromptTemplateMap] = useState<
    { id: string; issueType: string; promptTemplate: string }[]
  >([]);
  const [promptTemplateMode, setPromptTemplateMode] = useState<'single' | 'by-issue-type'>('single');

  // ---- PA-198: Review loop orchestration (Jira-only) --------------------------
  const [reviewLoopEnabled, setReviewLoopEnabled] = useState(false);
  const [reviewLoopTriggerLabel, setReviewLoopTriggerLabel] = useState(
    DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
  );
  const [reviewLoopOrchestratorAgent, setReviewLoopOrchestratorAgent] = useState('');
  const [reviewLoopOrchestratorModel, setReviewLoopOrchestratorModel] = useState('');
  const [reviewLoopDefaultWorkerAgent, setReviewLoopDefaultWorkerAgent] = useState('');
  const [reviewLoopDefaultWorkerModel, setReviewLoopDefaultWorkerModel] = useState('');
  const [reviewLoopReviewers, setReviewLoopReviewers] = useState<
    { id: string; agent: string; model: string }[]
  >([]);
  const [reviewLoopMaxRounds, setReviewLoopMaxRounds] = useState(DEFAULT_REVIEW_LOOP_MAX_ROUNDS);
  const [reviewLoopWorkersInheritSkipPermissions, setReviewLoopWorkersInheritSkipPermissions] =
    useState(false);
  const [reviewLoopJiraMcpRegistryId, setReviewLoopJiraMcpRegistryId] = useState('');
  const [mcpRegistries, setMcpRegistries] = useState<McpRegistrySummary[]>([]);
  const [reviewLoopOrchestratorPrompt, setReviewLoopOrchestratorPrompt] = useState('');
  const [reviewLoopReviewPrompt, setReviewLoopReviewPrompt] = useState('');

  // PA-301: Opt-in CI push-session routing settings (forgejo-actions & bamboo).
  const [hadSavedPushRouting, setHadSavedPushRouting] = useState(false);
  const [pushRoutingEnabled, setPushRoutingEnabled] = useState(false);
  const [pushRoutingMaxAttempts, setPushRoutingMaxAttempts] = useState(
    DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS,
  );
  const [pushRoutingMaxAgeMinutes, setPushRoutingMaxAgeMinutes] = useState(
    DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES,
  );
  const [pushRoutingAttachLogs, setPushRoutingAttachLogs] = useState(true);
  const [pushRoutingWhenBusy, setPushRoutingWhenBusy] =
    useState<CiPushSessionRoutingWhenBusy>('fallback');
  const [hadSavedReviewLoop, setHadSavedReviewLoop] = useState(false);

  // ---- PA-200: Epic orchestration mode (Jira-only, applied to Epic type) ------
  const [epicOrchEnabled, setEpicOrchEnabled] = useState(false);
  const [epicOrchReviewTriggerLabel, setEpicOrchReviewTriggerLabel] = useState(
    DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
  );
  const [epicOrchOrchestratorAgent, setEpicOrchOrchestratorAgent] = useState('');
  const [epicOrchOrchestratorModel, setEpicOrchOrchestratorModel] = useState('');
  const [epicOrchDefaultWorkerAgent, setEpicOrchDefaultWorkerAgent] = useState('');
  const [epicOrchDefaultWorkerModel, setEpicOrchDefaultWorkerModel] = useState('');
  const [epicOrchReviewers, setEpicOrchReviewers] = useState<
    { id: string; agent: string; model: string }[]
  >([]);
  const [epicOrchMaxRounds, setEpicOrchMaxRounds] = useState(DEFAULT_REVIEW_LOOP_MAX_ROUNDS);
  const [epicOrchWorkersInheritSkipPermissions, setEpicOrchWorkersInheritSkipPermissions] =
    useState(false);
  const [epicOrchJiraMcpRegistryId, setEpicOrchJiraMcpRegistryId] = useState('');
  const [epicOrchLinkFieldId, setEpicOrchLinkFieldId] = useState(DEFAULT_EPIC_LINK_FIELD_ID);
  const [epicOrchOrchestratorPrompt, setEpicOrchOrchestratorPrompt] = useState('');
  const [epicOrchReviewPrompt, setEpicOrchReviewPrompt] = useState('');
  const [hadSavedEpicOrch, setHadSavedEpicOrch] = useState(false);

  const loadDeliveries = useCallback(async () => {
    if (isNew) return;
    try {
      const res = await api.listWebhookDeliveries(id);
      setDeliveries(res.deliveries);
      setCounts(res.counts);
      const earliest = res.deliveries.at(-1);
      setFirstDeliveryAt(earliest?.receivedAt ?? null);
    } catch (err) {
      onApiError(err);
    }
  }, [id, isNew, onApiError]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.listAgents(),
      api.listWorkspaces(),
      api.listProjects().catch(() => ({ projects: [] as ProjectInfo[] })),
      isNew ? Promise.resolve(null) : api.getWebhook(id),
      // Tolerated failure, like `listProjects` above: a webhook stays fully
      // editable with no Pocket Agents available, the dropdown just has one
      // fewer group.
      api.listPlannerWorkspaces().catch(() => ({ workspaces: [] as PlannerWorkspace[] })),
      api.listPlannerModels().catch(() => ({ models: [] as PlannerModel[] })),
      api.listPlannerProviders().catch(() => ({ providers: [] as PlannerProvider[] })),
      // PA-171: tolerated like the two above — a server predating webhook
      // routing answers 404, and the editor then looks exactly as it did.
      api.getWebhookRouting().catch(() => null),
      api.listMcpRegistries().catch(() => ({ registries: [] as McpRegistrySummary[] })),
    ])
      .then(([a, w, p, hook, pocket, pm, pp, rt, mcp]) => {
        if (cancelled) return;
        setRouting(rt);
        setMcpRegistries(mcp.registries);
        setAgents(a.agents);
        setPocketAgents(pocket.workspaces);
        setPlannerModels(pm.models);
        setPlannerProviders(pp.providers);
        setWorkspaces(w.workspaces);
        setProjects(p.projects);

        if (hook) {
          hydrate(hook);
        } else {
          setCwd(w.workspaces[0]?.path ?? '');
          const structured = a.agents.find(
            (x) => x.transports.includes('structured') && x.available,
          );
          setAgent(structured?.id ?? 'claude');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not load this webhook.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };

    function hydrate(hook: Webhook): void {
      setType(hook.type);
      setName(hook.name);
      setSlug(hook.slug);
      setEnabled(hook.enabled);
      setAuthMode(hook.authMode);
      setCwd(hook.cwd);
      setHostId(hook.hostId ?? null);
      setAgent(hook.agent);
      setPromptTemplate(hook.promptTemplate);
      setWorktreeMode(hook.worktreeMode);
      setModel(hook.model ?? '');
      setEffort(hook.effort ?? '');
      setSkipPermissions(hook.skipPermissionsEnabled);
      setAutoSelectAgentModel(hook.autoSelectAgentModel ?? false);
      setConversationMode(hook.conversationMode);
      setOverlapPolicy(hook.overlapPolicy);
      setDirectoryPolicy(hook.directoryPolicy);
      setSkipQueueLabelEnabled(hook.skipQueueLabelEnabled ?? false);
      setAgentIdentity(hook.agentIdentity ?? '');
      setAutoRoute(hook.autoRoute ?? 'off');
      setRouteCache(hook.routeCache ?? []);
      setMaxConcurrent(hook.maxConcurrent);
      setStorePayloads(hook.storePayloads);
      setDeliveryPath(hook.deliveryPath);

      if (hook.config.type === 'bamboo') {
        const f = hook.config.filter;
        setPlanKeys((f.planKeys ?? []).join(', '));
        setBuildStates(f.buildStates ?? []);
        setNotificationTypes((f.notificationTypes ?? []).join(', '));
        setExcludeTriggerReasons((f.excludeTriggerReasons ?? []).join(', '));
        setPlanMap(
          hook.config.planMap.map((e) => ({
            id: crypto.randomUUID(),
            planKey: e.planKey,
            cwd: e.cwd,
            hostId: e.hostId,
          })),
        );
        setDirectoryMode(hook.config.planMap.length > 0 ? 'auto-map' : 'workspace');
        setBambooPromptTemplateMap(
          (hook.config.promptTemplateMap ?? []).map((e) => ({
            id: crypto.randomUUID(),
            buildState: e.buildState,
            promptTemplate: e.promptTemplate,
          })),
        );
        setPromptTemplateMode(
          (hook.config.promptTemplateMap ?? []).length > 0 ? 'by-issue-type' : 'single',
        );
        const pr = hook.config.pushSessionRouting;
        if (pr) {
          setHadSavedPushRouting(true);
          setPushRoutingEnabled(pr.enabled);
          setPushRoutingMaxAttempts(pr.maxAutoFixAttempts ?? DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS);
          setPushRoutingMaxAgeMinutes(pr.maxPushAgeMinutes ?? DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES);
          setPushRoutingAttachLogs(pr.attachFailureLogs ?? true);
          setPushRoutingWhenBusy(pr.whenBusy ?? 'fallback');
        } else {
          setHadSavedPushRouting(false);
          setPushRoutingEnabled(false);
          setPushRoutingMaxAttempts(DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS);
          setPushRoutingMaxAgeMinutes(DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES);
          setPushRoutingAttachLogs(true);
          setPushRoutingWhenBusy('fallback');
        }
        return;
      }

      if (hook.config.type === 'forgejo-actions') {
        const f = hook.config.filter;
        setForgejoRepositories((f.repositories ?? []).join(', '));
        setForgejoWorkflows((f.workflows ?? []).join(', '));
        setForgejoBranches((f.branches ?? []).join(', '));
        setForgejoBuildStates(f.buildStates ?? []);
        setForgejoExcludeActors((f.excludeActors ?? []).join(', '));
        setRepoMap(
          hook.config.repoMap.map((e) => ({
            id: crypto.randomUUID(),
            repo: e.repo,
            cwd: e.cwd,
            hostId: e.hostId,
          })),
        );
        setDirectoryMode(hook.config.repoMap.length > 0 ? 'auto-map' : 'workspace');
        setForgejoActionsPromptTemplateMap(
          (hook.config.promptTemplateMap ?? []).map((e) => ({
            id: crypto.randomUUID(),
            buildState: e.buildState,
            promptTemplate: e.promptTemplate,
          })),
        );
        setPromptTemplateMode(
          (hook.config.promptTemplateMap ?? []).length > 0 ? 'by-issue-type' : 'single',
        );
        const pr = hook.config.pushSessionRouting;
        if (pr) {
          setHadSavedPushRouting(true);
          setPushRoutingEnabled(pr.enabled);
          setPushRoutingMaxAttempts(pr.maxAutoFixAttempts ?? DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS);
          setPushRoutingMaxAgeMinutes(pr.maxPushAgeMinutes ?? DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES);
          setPushRoutingAttachLogs(pr.attachFailureLogs ?? true);
          setPushRoutingWhenBusy(pr.whenBusy ?? 'fallback');
        } else {
          setHadSavedPushRouting(false);
          setPushRoutingEnabled(false);
          setPushRoutingMaxAttempts(DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS);
          setPushRoutingMaxAgeMinutes(DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES);
          setPushRoutingAttachLogs(true);
          setPushRoutingWhenBusy('fallback');
        }
        return;
      }

      if (hook.config.type === 'forgejo-issue') {
        const f = hook.config.filter;
        setForgejoIssueEvents(f.events ?? []);
        setForgejoRepositories((f.repositories ?? []).join(', '));
        setAssignees((f.assignees ?? []).join(', '));
        setLabels((f.labels ?? []).join(', '));
        setLabelMode(f.labelMode ?? 'any');
        setForgejoIssueStates(f.states ?? []);
        setExcludeActors((f.excludeActors ?? []).join(', '));
        setEchoGraceSeconds(f.echoGraceSeconds ?? DEFAULT_ECHO_GRACE_SECONDS);
        setForgejoIncludePrComments(f.includePullRequestComments ?? false);
        setRepoMap(
          hook.config.repoMap.map((e) => ({
            id: crypto.randomUUID(),
            repo: e.repo,
            cwd: e.cwd,
            hostId: e.hostId,
          })),
        );
        setDirectoryMode(hook.config.repoMap.length > 0 ? 'auto-map' : 'workspace');
        setForgejoIssuePromptTemplateMap(
          (hook.config.promptTemplateMap ?? []).map((e) => ({
            id: crypto.randomUUID(),
            label: e.label,
            promptTemplate: e.promptTemplate,
          })),
        );
        setPromptTemplateMode(
          (hook.config.promptTemplateMap ?? []).length > 0 ? 'by-issue-type' : 'single',
        );
        return;
      }

      const f = hook.config.filter;
      setEvents(f.events ?? []);
      setProjectKeys((f.projectKeys ?? []).join(', '));
      setIssueTypes((f.issueTypes ?? []).join(', '));
      setAssignees((f.assignees ?? []).join(', '));
      setChangedFields((f.changedFields ?? []).join(', '));
      setLabels((f.labels ?? []).join(', '));
      setLabelMode(f.labelMode ?? 'any');
      setExcludeActors((f.excludeActors ?? []).join(', '));
      setEchoGraceSeconds(f.echoGraceSeconds ?? DEFAULT_ECHO_GRACE_SECONDS);
      setProjectMap(
        hook.config.projectMap.map((e) => ({
          id: crypto.randomUUID(),
          projectKey: e.projectKey,
          cwd: e.cwd,
          hostId: e.hostId,
        })),
      );
      setDirectoryMode(hook.config.projectMap.length > 0 ? 'auto-map' : 'workspace');
      setPromptTemplateMap(
        (hook.config.promptTemplateMap ?? []).map((e) => ({
          id: crypto.randomUUID(),
          issueType: e.issueType,
          promptTemplate: e.promptTemplate,
        })),
      );
      setPromptTemplateMode(
        (hook.config.promptTemplateMap ?? []).length > 0 ? 'by-issue-type' : 'single',
      );
      const rl = hook.config.reviewLoop;
      if (rl) {
        setHadSavedReviewLoop(true);
        setReviewLoopEnabled(rl.enabled);
        setReviewLoopTriggerLabel(rl.triggerLabel || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL);
        setReviewLoopOrchestratorAgent(
          rl.orchestratorAgent
            ? (parsePocketAgentId(rl.orchestratorAgent) ?? rl.orchestratorAgent)
            : '',
        );
        setReviewLoopOrchestratorModel(rl.orchestratorModel ?? '');
        setReviewLoopDefaultWorkerAgent(rl.defaultWorkerAgent ?? '');
        setReviewLoopDefaultWorkerModel(rl.defaultWorkerModel ?? '');
        setReviewLoopReviewers(
          (rl.reviewers ?? []).map((r) => ({
            id: crypto.randomUUID(),
            agent: r.agent,
            model: r.model ?? '',
          })),
        );
        setReviewLoopMaxRounds(rl.maxRounds ?? DEFAULT_REVIEW_LOOP_MAX_ROUNDS);
        setReviewLoopWorkersInheritSkipPermissions(rl.workersInheritSkipPermissions ?? false);
        setReviewLoopJiraMcpRegistryId(rl.jiraMcpRegistryId ?? '');
        setReviewLoopOrchestratorPrompt(rl.orchestratorPromptTemplate ?? '');
        setReviewLoopReviewPrompt(rl.reviewPromptTemplate ?? '');
      } else {
        setHadSavedReviewLoop(false);
      }
      const eo = hook.config.epicOrchestration;
      if (eo) {
        setHadSavedEpicOrch(true);
        setEpicOrchEnabled(eo.enabled);
        setEpicOrchReviewTriggerLabel(eo.reviewTriggerLabel || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL);
        setEpicOrchOrchestratorAgent(
          eo.orchestratorAgent
            ? (parsePocketAgentId(eo.orchestratorAgent) ?? eo.orchestratorAgent)
            : '',
        );
        setEpicOrchOrchestratorModel(eo.orchestratorModel ?? '');
        setEpicOrchDefaultWorkerAgent(eo.defaultWorkerAgent ?? '');
        setEpicOrchDefaultWorkerModel(eo.defaultWorkerModel ?? '');
        setEpicOrchReviewers(
          (eo.reviewers ?? []).map((r) => ({
            id: crypto.randomUUID(),
            agent: r.agent,
            model: r.model ?? '',
          })),
        );
        setEpicOrchMaxRounds(eo.maxRounds ?? DEFAULT_REVIEW_LOOP_MAX_ROUNDS);
        setEpicOrchWorkersInheritSkipPermissions(eo.workersInheritSkipPermissions ?? false);
        setEpicOrchJiraMcpRegistryId(eo.jiraMcpRegistryId ?? '');
        setEpicOrchLinkFieldId(eo.epicLinkFieldId || DEFAULT_EPIC_LINK_FIELD_ID);
        setEpicOrchOrchestratorPrompt(eo.orchestratorPromptTemplate ?? '');
        setEpicOrchReviewPrompt(eo.reviewPromptTemplate ?? '');
      } else {
        setHadSavedEpicOrch(false);
      }
    }
  }, [id, isNew, onApiError]);

  useEffect(() => {
    void loadDeliveries();
  }, [loadDeliveries]);

  const structuredAgents = agents.filter((a) => a.transports.includes('structured'));
  const selectedAgent = agents.find((a) => a.id === agent) ?? null;
  /**
   * `staticModels` wins over `cachedModels` when non-empty, which is the rule
   * `AgentInfo.staticModels` itself states. It matters here for exactly one
   * kind of agent: a custom Claude provider (PA-28) has never reported a
   * catalog through a live session, so `cachedModels` is empty and this
   * datalist was blank — while the adapter's declared list is precisely the
   * set of ids the provider will accept.
   */
  const agentModels =
    (selectedAgent?.staticModels ?? []).length > 0
      ? (selectedAgent?.staticModels ?? [])
      : (selectedAgent?.cachedModels ?? []);

  /**
   * PA-10: whether the chosen agent is a Pocket Agent.
   *
   * Parsed with the protocol's own helper rather than a local `startsWith`, so
   * this and the server can never disagree about what a Pocket Agent id looks
   * like — the same argument that keeps the cron solver and the prompt renderer
   * in `packages/protocol`.
   */
  const pocketWorkspaceId = parsePocketAgentId(agent);
  const isPocketAgent = pocketWorkspaceId !== null;
  const selectedPocketAgent = pocketAgents.find((w) => w.id === pocketWorkspaceId) ?? null;

  /**
   * One value space, two groups. `SelectRowNative` renders a flat list, so the
   * grouping is carried by the label prefix rather than by an `<optgroup>`.
   *
   * A Pocket Agent that was deleted after this webhook was saved is appended as
   * its own option, so the select does not silently snap to the first entry and
   * make the next save quietly rewrite the agent — the same reason the coding
   * list keeps `(not installed)` agents visible rather than filtering them out.
   */
  const agentOptions = useMemo(() => {
    const options = structuredAgents.map((a) => ({
      value: a.id,
      label: a.available ? a.displayName : `${a.displayName} (not installed)`,
    }));
    for (const w of pocketAgents) {
      options.push({ value: pocketAgentId(w.id), label: `Pocket Agent · ${w.name}` });
    }
    if (isPocketAgent && selectedPocketAgent === null) {
      options.push({ value: agent, label: 'Pocket Agent (deleted)' });
    }
    return options;
  }, [structuredAgents, pocketAgents, agent, isPocketAgent, selectedPocketAgent]);

  const flatProjects = useMemo(() => flattenProjects(projects), [projects]);
  const dirOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: { value: string; label: string }[] = [];
    for (const w of workspaces) {
      if (seen.has(w.path)) continue;
      seen.add(w.path);
      out.push({ value: w.path, label: w.path });
    }
    for (const p of flatProjects) {
      // `'virtual:shell'` used to need excluding here; PA-25 moved shell
      // sessions out of the project list entirely, so every `p.cwd` reaching
      // this picker is a real directory again.
      if (seen.has(p.cwd)) continue;
      seen.add(p.cwd);
      out.push({ value: p.cwd, label: p.workspaceLabel || p.name });
    }
    return out;
  }, [workspaces, flatProjects]);

  /**
   * Whether the chosen directory is a git repository.
   *
   * Load-bearing rather than cosmetic: a worktree mode in a non-repo directory
   * fails on the *first delivery* with "Not a git repository", which is a
   * confusing way to discover the problem — the webhook looked fine when it was
   * saved. Checked from whichever source knows about this path.
   */
  const selectedIsRepo = useMemo(() => {
    // In `auto-map` mode `cwd` is hidden and may be stale — there is no single
    // directory to check (each mapped project has its own, validated
    // server-side at save time), so this must not nag based on it.
    if (directoryMode === 'auto-map') return true;
    // PA-171: a path on another host says nothing about this server's folder
    // of the same name; that host checks it when the run starts.
    if (isRemoteHost(routing, hostId)) return true;
    const ws = workspaces.find((w) => w.path === cwd);
    if (ws !== undefined) return ws.isGitRepo;
    const proj = flatProjects.find((p) => p.cwd === cwd);
    // Unknown means "do not nag": a directory neither list knows about is not
    // evidence that it is not a repo.
    return proj?.isGitRepo ?? true;
  }, [directoryMode, cwd, workspaces, flatProjects, routing, hostId]);

  useEffect(() => {
    // Fall back rather than letting the user save something that cannot work.
    if (!selectedIsRepo && worktreeMode !== 'none') setWorktreeMode('none');
  }, [selectedIsRepo, worktreeMode]);

  const filter = useMemo((): JiraWebhookFilter => {
    const f: JiraWebhookFilter = {};
    if (events.length > 0) f.events = events;
    const pk = csvToList(projectKeys).map((k) => k.toUpperCase());
    if (pk.length > 0) f.projectKeys = pk;
    const it = csvToList(issueTypes);
    if (it.length > 0) f.issueTypes = it;
    const asn = csvToList(assignees);
    if (asn.length > 0) f.assignees = asn;
    const cf = csvToList(changedFields);
    if (cf.length > 0) f.changedFields = cf;
    const lb = csvToList(labels);
    if (lb.length > 0) {
      f.labels = lb;
      f.labelMode = labelMode;
    }
    const ex = csvToList(excludeActors);
    if (ex.length > 0) {
      f.excludeActors = ex;
      if (echoGraceSeconds !== DEFAULT_ECHO_GRACE_SECONDS) {
        f.echoGraceSeconds = echoGraceSeconds;
      }
    }
    return f;
  }, [
    events,
    projectKeys,
    issueTypes,
    assignees,
    changedFields,
    labels,
    labelMode,
    excludeActors,
    echoGraceSeconds,
  ]);

  /**
   * Empty means "match everything", which is the footgun of the whole form.
   * `excludeActors` and `echoGraceSeconds` are deliberately not counted here:
   * they suppress self-echoes from shared agent accounts, not the trigger
   * population the warning is about — a webhook with only echo suppression set
   * still starts an agent for every issue event in every project the Jira user
   * can see.
   */
  const filterIsEmpty =
    Object.keys(filter).filter((k) => k !== 'excludeActors' && k !== 'echoGraceSeconds').length === 0;

  const bambooFilter = useMemo((): BambooWebhookFilter => {
    const f: BambooWebhookFilter = {};
    const pk = csvToList(planKeys).map((k) => k.toUpperCase());
    if (pk.length > 0) f.planKeys = pk;
    if (buildStates.length > 0) f.buildStates = buildStates as BambooWebhookFilter['buildStates'];
    const nt = csvToList(notificationTypes);
    if (nt.length > 0) f.notificationTypes = nt;
    const ex = csvToList(excludeTriggerReasons);
    if (ex.length > 0) f.excludeTriggerReasons = ex;
    return f;
  }, [planKeys, buildStates, notificationTypes, excludeTriggerReasons]);

  /** Same footgun warning as `filterIsEmpty`, for a Bamboo webhook's filter. */
  const bambooFilterIsEmpty =
    Object.keys(bambooFilter).filter((k) => k !== 'excludeTriggerReasons').length === 0;

  const forgejoActionsFilter = useMemo((): ForgejoActionsWebhookFilter => {
    const f: ForgejoActionsWebhookFilter = {};
    const repos = csvToList(forgejoRepositories);
    if (repos.length > 0) f.repositories = repos;
    const wfs = csvToList(forgejoWorkflows);
    if (wfs.length > 0) f.workflows = wfs;
    const brs = csvToList(forgejoBranches);
    if (brs.length > 0) f.branches = brs;
    if (forgejoBuildStates.length > 0) f.buildStates = forgejoBuildStates;
    const ex = csvToList(forgejoExcludeActors);
    if (ex.length > 0) f.excludeActors = ex;
    return f;
  }, [forgejoRepositories, forgejoWorkflows, forgejoBranches, forgejoBuildStates, forgejoExcludeActors]);

  const forgejoActionsFilterIsEmpty =
    Object.keys(forgejoActionsFilter).filter((k) => k !== 'excludeActors').length === 0;

  const forgejoIssueFilter = useMemo((): ForgejoIssueWebhookFilter => {
    const f: ForgejoIssueWebhookFilter = {};
    if (forgejoIssueEvents.length > 0) f.events = forgejoIssueEvents;
    const repos = csvToList(forgejoRepositories);
    if (repos.length > 0) f.repositories = repos;
    const asn = csvToList(assignees);
    if (asn.length > 0) f.assignees = asn;
    const lb = csvToList(labels);
    if (lb.length > 0) {
      f.labels = lb;
      f.labelMode = labelMode;
    }
    if (forgejoIssueStates.length > 0) f.states = forgejoIssueStates;
    const ex = csvToList(excludeActors);
    if (ex.length > 0) {
      f.excludeActors = ex;
      if (echoGraceSeconds !== DEFAULT_ECHO_GRACE_SECONDS) {
        f.echoGraceSeconds = echoGraceSeconds;
      }
    }
    if (forgejoIncludePrComments) f.includePullRequestComments = true;
    return f;
  }, [
    forgejoIssueEvents,
    forgejoRepositories,
    assignees,
    labels,
    labelMode,
    forgejoIssueStates,
    excludeActors,
    echoGraceSeconds,
    forgejoIncludePrComments,
  ]);

  const forgejoIssueFilterIsEmpty =
    Object.keys(forgejoIssueFilter).filter(
      (k) => k !== 'excludeActors' && k !== 'echoGraceSeconds' && k !== 'includePullRequestComments',
    ).length === 0;

  const addProjectRoute = (): void => {
    // Blank, not the base `cwd`: a pre-filled row looks already-configured,
    // which is exactly how a mapping silently ends up routing to the same
    // directory as everything else — the row *looked* done and nobody noticed
    // it needed changing. Blank forces a deliberate choice via the select's
    // own placeholder option.
    setProjectMap((prev) => [...prev, { id: crypto.randomUUID(), projectKey: '', cwd: '' }]);
  };
  const removeProjectRoute = (id: string): void => {
    setProjectMap((prev) => prev.filter((r) => r.id !== id));
  };
  const updateProjectRoute = (
    id: string,
    patch: Partial<Omit<MapRow<'projectKey'>, 'id'>>,
  ): void => {
    setProjectMap((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  /** Blank rows are dropped rather than rejected — a half-filled-in row while typing is not an error. */
  const cleanedProjectMap = useMemo(
    () =>
      projectMap
        .map((r) => serializeMapRow(routing, 'projectKey', r.projectKey.trim().toUpperCase(), r.cwd.trim(), r.hostId))
        .filter((r) => r.projectKey !== '' && r.cwd !== ''),
    [projectMap, routing],
  );

  /** The one thing Save must refuse — mirrors the route's own duplicate check. */
  const projectMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedProjectMap) {
      if (seen.has(r.projectKey)) return r.projectKey;
      seen.add(r.projectKey);
    }
    return null;
  }, [cleanedProjectMap]);

  /**
   * What actually reaches the server. `workspace` mode sends an empty map
   * regardless of whatever rows are sitting in state — switching modes must
   * not leave a stale mapping behind that reactivates the next time someone
   * flips back to `auto-map`, and it's what makes the two modes genuinely
   * mutually exclusive rather than just visually so.
   */
  const effectiveProjectMap = directoryMode === 'auto-map' ? cleanedProjectMap : [];

  const addPromptTemplateRoute = (): void => {
    setPromptTemplateMap((prev) => [
      ...prev,
      { id: crypto.randomUUID(), issueType: 'All type', promptTemplate: DEFAULT_JIRA_PROMPT_TEMPLATE },
    ]);
  };
  const removePromptTemplateRoute = (id: string): void => {
    setPromptTemplateMap((prev) => prev.filter((r) => r.id !== id));
  };
  const updatePromptTemplateRoute = (
    id: string,
    patch: Partial<{ issueType: string; promptTemplate: string }>,
  ): void => {
    setPromptTemplateMap((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  /** Blank rows are dropped rather than rejected — a half-filled-in row while typing is not an error. */
  const cleanedPromptTemplateMap = useMemo(
    () =>
      promptTemplateMap
        .map((r) => ({
          issueType: r.issueType.trim(),
          promptTemplate: r.promptTemplate.trim(),
        }))
        .filter((r) => r.issueType !== '' && r.promptTemplate !== ''),
    [promptTemplateMap],
  );

  /** Reject duplicate issue type mapping */
  const promptTemplateMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedPromptTemplateMap) {
      const key = r.issueType.toLowerCase();
      if (seen.has(key)) return r.issueType;
      seen.add(key);
    }
    return null;
  }, [cleanedPromptTemplateMap]);

  const effectivePromptTemplateMap =
    promptTemplateMode === 'by-issue-type' ? cleanedPromptTemplateMap : [];

  // ---- Bamboo plan map (mirrors the Jira project-map handlers above) --------
  const addPlanRoute = (): void => {
    setPlanMap((prev) => [...prev, { id: crypto.randomUUID(), planKey: '', cwd: '' }]);
  };
  const removePlanRoute = (id: string): void => {
    setPlanMap((prev) => prev.filter((r) => r.id !== id));
  };
  const updatePlanRoute = (id: string, patch: Partial<Omit<MapRow<'planKey'>, 'id'>>): void => {
    setPlanMap((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };
  const cleanedPlanMap = useMemo(
    () =>
      planMap
        .map((r) => serializeMapRow(routing, 'planKey', r.planKey.trim().toUpperCase(), r.cwd.trim(), r.hostId))
        .filter((r) => r.planKey !== '' && r.cwd !== ''),
    [planMap, routing],
  );
  const planMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedPlanMap) {
      if (seen.has(r.planKey)) return r.planKey;
      seen.add(r.planKey);
    }
    return null;
  }, [cleanedPlanMap]);
  const effectivePlanMap = directoryMode === 'auto-map' ? cleanedPlanMap : [];

  // ---- PA-198: Review loop helpers ------------------------------------------
  const addReviewLoopReviewer = (): void => {
    const defaultCandidate =
      structuredAgents.find((a) => a.id !== (reviewLoopDefaultWorkerAgent || agent))?.id ??
      structuredAgents[0]?.id ??
      'codex';
    setReviewLoopReviewers((prev) => [
      ...prev,
      { id: crypto.randomUUID(), agent: defaultCandidate, model: '' },
    ]);
  };
  const removeReviewLoopReviewer = (rowId: string): void => {
    setReviewLoopReviewers((prev) => prev.filter((r) => r.id !== rowId));
  };
  const updateReviewLoopReviewer = (
    rowId: string,
    patch: Partial<{ agent: string; model: string }>,
  ): void => {
    setReviewLoopReviewers((prev) =>
      prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)),
    );
  };
  const moveReviewLoopReviewer = (index: number, delta: -1 | 1): void => {
    setReviewLoopReviewers((prev) => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      if (item) copy.splice(nextIndex, 0, item);
      return copy;
    });
  };
  const buildReviewLoopPayload = (): JiraReviewLoopConfig => ({
    enabled: reviewLoopEnabled,
    triggerLabel: reviewLoopTriggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
    orchestratorAgent: reviewLoopOrchestratorAgent.trim() || null,
    orchestratorModel: reviewLoopOrchestratorModel.trim() || null,
    defaultWorkerAgent: reviewLoopDefaultWorkerAgent.trim() || null,
    defaultWorkerModel: reviewLoopDefaultWorkerModel.trim() || null,
    reviewers: reviewLoopReviewers
      .filter((r) => r.agent.trim() !== '')
      .map((r) => ({
        agent: r.agent.trim(),
        model: r.model.trim() || null,
      })),
    maxRounds: Math.max(1, Math.min(MAX_REVIEW_LOOP_MAX_ROUNDS, reviewLoopMaxRounds)),
    workersInheritSkipPermissions: reviewLoopWorkersInheritSkipPermissions,
    jiraMcpRegistryId: reviewLoopJiraMcpRegistryId.trim() || null,
    orchestratorPromptTemplate: reviewLoopOrchestratorPrompt.trim() || null,
    reviewPromptTemplate: reviewLoopReviewPrompt.trim() || null,
  });

  // ---- PA-200: Epic orchestration helpers -----------------------------------
  const addEpicOrchReviewer = (): void => {
    const defaultCandidate =
      structuredAgents.find((a) => a.id !== (epicOrchDefaultWorkerAgent || agent))?.id ??
      structuredAgents[0]?.id ??
      'codex';
    setEpicOrchReviewers((prev) => [
      ...prev,
      { id: crypto.randomUUID(), agent: defaultCandidate, model: '' },
    ]);
  };
  const removeEpicOrchReviewer = (rowId: string): void => {
    setEpicOrchReviewers((prev) => prev.filter((r) => r.id !== rowId));
  };
  const updateEpicOrchReviewer = (
    rowId: string,
    patch: Partial<{ agent: string; model: string }>,
  ): void => {
    setEpicOrchReviewers((prev) =>
      prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)),
    );
  };
  const moveEpicOrchReviewer = (index: number, delta: -1 | 1): void => {
    setEpicOrchReviewers((prev) => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      if (item) copy.splice(nextIndex, 0, item);
      return copy;
    });
  };
  const buildEpicOrchestrationPayload = (): JiraEpicOrchestrationConfig => ({
    enabled: epicOrchEnabled,
    reviewTriggerLabel: epicOrchReviewTriggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
    orchestratorAgent: epicOrchOrchestratorAgent.trim() || null,
    orchestratorModel: epicOrchOrchestratorModel.trim() || null,
    defaultWorkerAgent: epicOrchDefaultWorkerAgent.trim() || null,
    defaultWorkerModel: epicOrchDefaultWorkerModel.trim() || null,
    reviewers: epicOrchReviewers
      .filter((r) => r.agent.trim() !== '')
      .map((r) => ({
        agent: r.agent.trim(),
        model: r.model.trim() || null,
      })),
    maxRounds: Math.max(1, Math.min(MAX_REVIEW_LOOP_MAX_ROUNDS, epicOrchMaxRounds)),
    workersInheritSkipPermissions: epicOrchWorkersInheritSkipPermissions,
    jiraMcpRegistryId: epicOrchJiraMcpRegistryId.trim() || null,
    epicLinkFieldId: epicOrchLinkFieldId.trim() || DEFAULT_EPIC_LINK_FIELD_ID,
    orchestratorPromptTemplate: epicOrchOrchestratorPrompt.trim() || null,
    reviewPromptTemplate: epicOrchReviewPrompt.trim() || null,
  });

  const buildPushSessionRoutingPayload = (): CiPushSessionRoutingConfig => ({
    enabled: pushRoutingEnabled,
    maxAutoFixAttempts: Math.max(
      MIN_PUSH_ROUTING_MAX_ATTEMPTS,
      Math.min(MAX_PUSH_ROUTING_MAX_ATTEMPTS, Math.round(pushRoutingMaxAttempts)),
    ),
    maxPushAgeMinutes: Math.max(
      MIN_PUSH_ROUTING_MAX_AGE_MINUTES,
      Math.min(MAX_PUSH_ROUTING_MAX_AGE_MINUTES, Math.round(pushRoutingMaxAgeMinutes)),
    ),
    attachFailureLogs: pushRoutingAttachLogs,
    whenBusy: pushRoutingWhenBusy,
  });

  const modelsForCodingAgent = (agentId: string) => {
    const info = agents.find((a) => a.id === agentId) ?? null;
    return (info?.staticModels ?? []).length > 0
      ? (info?.staticModels ?? [])
      : (info?.cachedModels ?? []);
  };
  const effectiveDefaultWorkerAgent =
    reviewLoopDefaultWorkerAgent.trim() || (!isPocketAgent ? agent : '');
  const effectiveDefaultWorkerInfo =
    agents.find((a) => a.id === effectiveDefaultWorkerAgent) ?? null;
  const effectiveDefaultWorkerFamily = effectiveDefaultWorkerAgent
    ? inferModelFamily(
        effectiveDefaultWorkerAgent,
        reviewLoopDefaultWorkerModel.trim() ||
          effectiveDefaultWorkerInfo?.defaultModel ||
          effectiveDefaultWorkerInfo?.staticModels?.[0]?.value ||
          null,
      )
    : 'unknown';
  const allReviewersSameFamily =
    reviewLoopReviewers.length > 0 &&
    effectiveDefaultWorkerAgent !== '' &&
    reviewLoopReviewers.every((r) => {
      const info = agents.find((a) => a.id === r.agent) ?? null;
      const fam = inferModelFamily(
        r.agent,
        r.model.trim() || info?.defaultModel || info?.staticModels?.[0]?.value || null,
      );
      return fam === effectiveDefaultWorkerFamily || (fam === 'unknown' && effectiveDefaultWorkerFamily === 'unknown');
    });

  // ---- Bamboo prompt-template-by-build-state map (mirrors the Jira one) -----
  const addBambooPromptTemplateRoute = (): void => {
    setBambooPromptTemplateMap((prev) => [
      ...prev,
      { id: crypto.randomUUID(), buildState: 'All states', promptTemplate: DEFAULT_BAMBOO_PROMPT_TEMPLATE },
    ]);
  };
  const removeBambooPromptTemplateRoute = (id: string): void => {
    setBambooPromptTemplateMap((prev) => prev.filter((r) => r.id !== id));
  };
  const updateBambooPromptTemplateRoute = (
    id: string,
    patch: Partial<{ buildState: string; promptTemplate: string }>,
  ): void => {
    setBambooPromptTemplateMap((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };
  const cleanedBambooPromptTemplateMap = useMemo(
    () =>
      bambooPromptTemplateMap
        .map((r) => ({ buildState: r.buildState.trim(), promptTemplate: r.promptTemplate.trim() }))
        .filter((r) => r.buildState !== '' && r.promptTemplate !== ''),
    [bambooPromptTemplateMap],
  );
  const bambooPromptTemplateMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedBambooPromptTemplateMap) {
      const key = r.buildState.toLowerCase();
      if (seen.has(key)) return r.buildState;
      seen.add(key);
    }
    return null;
  }, [cleanedBambooPromptTemplateMap]);
  const effectiveBambooPromptTemplateMap =
    promptTemplateMode === 'by-issue-type' ? cleanedBambooPromptTemplateMap : [];

  // ---- Forgejo repo map & prompt template maps -------------------------------
  const addRepoRoute = (): void => {
    setRepoMap((prev) => [...prev, { id: crypto.randomUUID(), repo: '', cwd: '' }]);
  };
  const removeRepoRoute = (rowId: string): void => {
    setRepoMap((prev) => prev.filter((r) => r.id !== rowId));
  };
  const updateRepoRoute = (rowId: string, patch: Partial<Omit<MapRow<'repo'>, 'id'>>): void => {
    setRepoMap((prev) => prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
  };
  const cleanedRepoMap = useMemo(
    () =>
      repoMap
        .map((r) => serializeMapRow(routing, 'repo', r.repo.trim().toLowerCase(), r.cwd.trim(), r.hostId))
        .filter((r) => r.repo !== '' && r.cwd !== ''),
    [repoMap, routing],
  );
  const repoMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedRepoMap) {
      if (seen.has(r.repo)) return r.repo;
      seen.add(r.repo);
    }
    return null;
  }, [cleanedRepoMap]);
  const effectiveRepoMap = directoryMode === 'auto-map' ? cleanedRepoMap : [];

  const addForgejoActionsPromptTemplateRoute = (): void => {
    setForgejoActionsPromptTemplateMap((prev) => [
      ...prev,
      { id: crypto.randomUUID(), buildState: 'All states', promptTemplate: DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE },
    ]);
  };
  const removeForgejoActionsPromptTemplateRoute = (rowId: string): void => {
    setForgejoActionsPromptTemplateMap((prev) => prev.filter((r) => r.id !== rowId));
  };
  const updateForgejoActionsPromptTemplateRoute = (
    rowId: string,
    patch: Partial<{ buildState: string; promptTemplate: string }>,
  ): void => {
    setForgejoActionsPromptTemplateMap((prev) =>
      prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)),
    );
  };
  const cleanedForgejoActionsPromptTemplateMap = useMemo(
    () =>
      forgejoActionsPromptTemplateMap
        .map((r) => ({ buildState: r.buildState.trim(), promptTemplate: r.promptTemplate.trim() }))
        .filter((r) => r.buildState !== '' && r.promptTemplate !== ''),
    [forgejoActionsPromptTemplateMap],
  );
  const forgejoActionsPromptTemplateMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedForgejoActionsPromptTemplateMap) {
      const key = r.buildState.toLowerCase();
      if (seen.has(key)) return r.buildState;
      seen.add(key);
    }
    return null;
  }, [cleanedForgejoActionsPromptTemplateMap]);
  const effectiveForgejoActionsPromptTemplateMap =
    promptTemplateMode === 'by-issue-type' ? cleanedForgejoActionsPromptTemplateMap : [];

  const addForgejoIssuePromptTemplateRoute = (): void => {
    setForgejoIssuePromptTemplateMap((prev) => [
      ...prev,
      { id: crypto.randomUUID(), label: 'All labels', promptTemplate: DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE },
    ]);
  };
  const removeForgejoIssuePromptTemplateRoute = (rowId: string): void => {
    setForgejoIssuePromptTemplateMap((prev) => prev.filter((r) => r.id !== rowId));
  };
  const updateForgejoIssuePromptTemplateRoute = (
    rowId: string,
    patch: Partial<{ label: string; promptTemplate: string }>,
  ): void => {
    setForgejoIssuePromptTemplateMap((prev) =>
      prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)),
    );
  };
  const cleanedForgejoIssuePromptTemplateMap = useMemo(
    () =>
      forgejoIssuePromptTemplateMap
        .map((r) => ({ label: r.label.trim(), promptTemplate: r.promptTemplate.trim() }))
        .filter((r) => r.label !== '' && r.promptTemplate !== ''),
    [forgejoIssuePromptTemplateMap],
  );
  const forgejoIssuePromptTemplateMapDuplicate = useMemo(() => {
    const seen = new Set<string>();
    for (const r of cleanedForgejoIssuePromptTemplateMap) {
      const key = r.label.toLowerCase();
      if (seen.has(key)) return r.label;
      seen.add(key);
    }
    return null;
  }, [cleanedForgejoIssuePromptTemplateMap]);
  const effectiveForgejoIssuePromptTemplateMap =
    promptTemplateMode === 'by-issue-type' ? cleanedForgejoIssuePromptTemplateMap : [];

  const isForgejoType = type === 'forgejo-actions' || type === 'forgejo-issue';
  const activeRouteMap = type === 'bamboo' ? planMap : isForgejoType ? repoMap : projectMap;

  // ---- PA-171: remote targets ------------------------------------------------
  /**
   * Empty unless this host's routing is configured (or a saved row already
   * names a host), which is what keeps a standalone install's editor looking
   * exactly as it did before remote targets existed.
   */
  const hostOptions = useMemo(
    () =>
      routingHostOptions(routing, [
        hostId,
        ...activeRouteMap.map((r) => r.hostId),
      ]),
    [routing, hostId, activeRouteMap],
  );
  const showHostPicker = hostOptions.length > 0;
  const hostSelectOptions = useMemo(
    () => [{ value: '', label: 'This server' }, ...hostOptions],
    [hostOptions],
  );
  const hostLabel = (id: string): string => routingHostLabel(routing, id);
  const topIsRemote = isRemoteHost(routing, hostId);
  const remoteTargets = remoteTargetHosts(
    routing,
    directoryMode,
    hostId,
    activeRouteMap,
  );
  const remoteLines = remoteDisclosure(
    remoteTargets.map(hostLabel),
    isPocketAgent ? 'none' : worktreeMode,
  );
  const localDirValues = useMemo(() => new Set(dirOptions.map((o) => o.value)), [dirOptions]);

  /**
   * Moving a target between machines keeps its path only where the path is
   * still meaningful: a local folder may well exist at the same path over
   * there, but a remote path that is not one of this server's folders would
   * leave the local picker showing one value while saving another.
   */
  const changeTopHost = (next: string): void => {
    const nextHost = next === '' ? null : next;
    setHostId(nextHost);
    if (!isRemoteHost(routing, nextHost) && !localDirValues.has(cwd)) setCwd(dirOptions[0]?.value ?? '');
  };
  const rowHostPatch = (row: { cwd: string }, next: string): { hostId: string | undefined; cwd?: string } =>
    next === '' || !isRemoteHost(routing, next)
      ? { hostId: undefined, ...(localDirValues.has(row.cwd) ? {} : { cwd: '' }) }
      : { hostId: next };

  const slugProblem =
    slug.trim() === '' ? null : WEBHOOK_SLUG_RE.test(slug.trim()) ? null : 'Lowercase letters, digits and dashes only.';

  const save = async (): Promise<void> => {
    if (busy) return;
    if (name.trim() === '') {
      const msg = 'Give the webhook a name.';
      setError(msg);
      setSaveStatus({ type: 'error', message: msg });
      return;
    }
    if (promptTemplate.trim() === '') {
      const msg = 'A webhook needs a prompt template.';
      setError(msg);
      setSaveStatus({ type: 'error', message: msg });
      return;
    }
    if (slugProblem !== null) {
      setError(slugProblem);
      setSaveStatus({ type: 'error', message: slugProblem });
      return;
    }
    if (type === 'bamboo' && authMode === 'hmac') {
      const msg = 'A Bamboo webhook can only use bearer-token auth — Bamboo cannot sign a request body.';
      setError(msg);
      setSaveStatus({ type: 'error', message: msg });
      return;
    }
    if (directoryMode === 'auto-map') {
      const dup =
        type === 'bamboo' ? planMapDuplicate : isForgejoType ? repoMapDuplicate : projectMapDuplicate;
      if (dup !== null) {
        const noun = type === 'bamboo' ? 'Plan' : isForgejoType ? 'Repository' : 'Project';
        const msg = `${noun} "${dup}" is mapped more than once.`;
        setError(msg);
        setSaveStatus({ type: 'error', message: msg });
        return;
      }
      const empty =
        type === 'bamboo'
          ? cleanedPlanMap.length === 0
          : isForgejoType
            ? cleanedRepoMap.length === 0
            : cleanedProjectMap.length === 0;
      if (empty) {
        const noun = type === 'bamboo' ? 'plan' : isForgejoType ? 'repository' : 'project';
        const msg = `Add at least one ${noun} mapping, or switch to Workspace mode.`;
        setError(msg);
        setSaveStatus({ type: 'error', message: msg });
        return;
      }
    }
    if (promptTemplateMode === 'by-issue-type') {
      const dup =
        type === 'bamboo'
          ? bambooPromptTemplateMapDuplicate
          : type === 'forgejo-actions'
            ? forgejoActionsPromptTemplateMapDuplicate
            : type === 'forgejo-issue'
              ? forgejoIssuePromptTemplateMapDuplicate
              : promptTemplateMapDuplicate;
      if (dup !== null) {
        const noun =
          type === 'bamboo' || type === 'forgejo-actions'
            ? 'Build state'
            : type === 'forgejo-issue'
              ? 'Label'
              : 'Issue type';
        const msg = `${noun} "${dup}" is mapped more than once.`;
        setError(msg);
        setSaveStatus({ type: 'error', message: msg });
        return;
      }
      const empty =
        type === 'bamboo'
          ? cleanedBambooPromptTemplateMap.length === 0
          : type === 'forgejo-actions'
            ? cleanedForgejoActionsPromptTemplateMap.length === 0
            : type === 'forgejo-issue'
              ? cleanedForgejoIssuePromptTemplateMap.length === 0
              : cleanedPromptTemplateMap.length === 0;
      if (empty) {
        const msg = 'Add at least one prompt template mapping, or switch to Single template mode.';
        setError(msg);
        setSaveStatus({ type: 'error', message: msg });
        return;
      }
    }
    if (remoteTargets.length > 0 && !isPocketAgent && worktreeMode === 'current-branch') {
      const msg = 'A worktree on the current branch cannot run on another host. Pick a new worktree per delivery or the project directory itself.';
      setError(msg);
      setSaveStatus({ type: 'error', message: msg });
      return;
    }
    {
      // The server refuses a relative remote path too; checking here names the row.
      const remoteRows: { label: string; cwd: string }[] = [];
      if (topIsRemote && directoryMode === 'workspace') remoteRows.push({ label: 'The project directory', cwd });
      if (directoryMode === 'auto-map') {
        const cleaned =
          type === 'bamboo'
            ? cleanedPlanMap
            : isForgejoType
              ? cleanedRepoMap
              : cleanedProjectMap;
        for (const r of cleaned) {
          if (r.hostId) {
            const label = 'planKey' in r ? r.planKey : 'repo' in r ? r.repo : r.projectKey;
            remoteRows.push({ label, cwd: r.cwd });
          }
        }
      }
      for (const r of remoteRows) {
        const problem = r.cwd.trim() === '' ? 'Enter an absolute path on that host.' : remoteCwdProblem(r.cwd);
        if (problem !== null) {
          const msg = `${r.label}: ${problem}`;
          setError(msg);
          setSaveStatus({ type: 'error', message: msg });
          return;
        }
      }
    }
    setBusy(true);
    setError(null);

    const common = {
      name: name.trim(),
      enabled,
      config:
        type === 'bamboo'
          ? {
              type: 'bamboo' as const,
              filter: bambooFilter,
              planMap: effectivePlanMap,
              promptTemplateMap: effectiveBambooPromptTemplateMap,
              ...(pushRoutingEnabled || hadSavedPushRouting
                ? { pushSessionRouting: buildPushSessionRoutingPayload() }
                : {}),
            }
          : type === 'forgejo-actions'
            ? {
                type: 'forgejo-actions' as const,
                filter: forgejoActionsFilter,
                repoMap: effectiveRepoMap,
                promptTemplateMap: effectiveForgejoActionsPromptTemplateMap,
                ...(pushRoutingEnabled || hadSavedPushRouting
                  ? { pushSessionRouting: buildPushSessionRoutingPayload() }
                  : {}),
              }
            : type === 'forgejo-issue'
              ? {
                  type: 'forgejo-issue' as const,
                  filter: forgejoIssueFilter,
                  repoMap: effectiveRepoMap,
                  promptTemplateMap: effectiveForgejoIssuePromptTemplateMap,
                }
              : {
                  type: 'jira' as const,
                  filter,
                  projectMap: effectiveProjectMap,
                  promptTemplateMap: effectivePromptTemplateMap,
                  ...(reviewLoopEnabled || hadSavedReviewLoop ? { reviewLoop: buildReviewLoopPayload() } : {}),
                  ...(epicOrchEnabled || hadSavedEpicOrch
                    ? { epicOrchestration: buildEpicOrchestrationPayload() }
                    : {}),
                },
      authMode,
      cwd: topIsRemote ? cwd.trim() : cwd,
      // PA-171: `null` rather than omitted, so moving the target back to this
      // server on an existing webhook actually clears the stored host.
      hostId: topIsRemote ? hostId : null,
      agent,
      promptTemplate,
      // PA-10: a Pocket Agent run has no project checkout to branch, so saving
      // anything else here would persist a setting the run silently ignores —
      // and would then be shown back to the user as if it applied.
      worktreeMode: isPocketAgent ? ('none' as CronWorktreeMode) : worktreeMode,
      conversationMode,
      overlapPolicy,
      directoryPolicy,
      skipQueueLabelEnabled,
      agentIdentity: agentIdentity.trim(),
      autoRoute,
      maxConcurrent,
      storePayloads,
      skipPermissions,
      autoSelectAgentModel,
    };

    try {
      if (isNew) {
        const created = await api.createWebhook({
          ...common,
          ...(slug.trim() !== '' ? { slug: slug.trim() } : {}),
          // On create an empty field is left absent so the agent's cached
          // default applies — distinct from the explicit `null` a PATCH sends.
          ...(model.trim() !== '' ? { model: model.trim() } : {}),
          // Same reasoning as `worktreeMode` above: a Pocket Agent run has no
          // effort level, so a value left over from a coding agent the user
          // switched away from would be saved and shown back as if it applied.
          ...(!isPocketAgent && effort.trim() !== '' ? { effort: effort.trim() } : {}),
        });
        // Stay on the page: the response carries the secret, and pasting it into
        // Jira is the next thing the user has to do. Navigating away — which is
        // what the cron editor does on save — would drop it.
        //
        // The hash is rewritten with `replaceState` rather than by navigating,
        // and the distinction is the whole trick: `replaceState` fires no
        // `hashchange`, so `useHashRoute` keeps reporting `'new'` and this
        // component is not remounted by its `key` — the secret survives. But a
        // reload, a share, or a back-button press now lands on the real webhook
        // instead of an empty "new" form.
        window.history.replaceState(
          null,
          '',
          `#/hooks/${encodeURIComponent(created.webhook.id)}`,
        );
        setSavedId(created.webhook.id);
        setSlug(created.webhook.slug);
        setDeliveryPath(created.webhook.deliveryPath);
        setSecret(created.secret);
        setToken(created.token ?? null);
        setSaveStatus({ type: 'success', message: 'Webhook created successfully.' });
      } else {
        const updated = await api.updateWebhook(id, {
          ...common,
          ...(slug.trim() !== '' ? { slug: slug.trim() } : {}),
          // Explicit `null`: an emptied field means "clear it", and an omitted
          // key would silently keep the old value.
          model: model.trim() === '' ? null : model.trim(),
          effort: isPocketAgent || effort.trim() === '' ? null : effort.trim(),
        });
        setDeliveryPath(updated.deliveryPath);
        setRouteCache(updated.routeCache ?? []);
        setSaveStatus({ type: 'success', message: 'Change Saved' });
      }
    } catch (err) {
      onApiError(err);
      const errMsg = err instanceof ApiError ? err.message : 'Could not save the webhook.';
      setError(errMsg);
      setSaveStatus({ type: 'error', message: errMsg });
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.sendTestDelivery(id);
      await loadDeliveries();
      if (res.sessionId) onOpenSession(res.sessionId);
      // PA-10: a pocket test delivery has no session, so without this branch
      // the button appeared to do nothing at all — `sessionId` is null by
      // design and `reason` is null on success.
      else if (res.plannerChatId) onOpenPlannerChat(res.plannerChatId);
      else if (res.reason) setError(`Test delivery: ${res.status} — ${res.reason}`);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not send a test delivery.');
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await api.previewWebhookPrompt(id, { promptTemplate });
      setPreview(
        res.filteredReason !== null
          ? `${res.prompt}\n\n--- This payload would NOT run: ${res.filteredReason}`
          : res.prompt,
      );
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not render a preview.');
    } finally {
      setBusy(false);
    }
  };

  const runRouteDetection = async (): Promise<void> => {
    if (isNew || detectingRoutes) return;
    setDetectingRoutes(true);
    setError(null);
    try {
      const res = await api.detectWebhookRoutes(id);
      setRouteCache(res.entries);
      await loadDeliveries();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not detect routes.');
    } finally {
      setDetectingRoutes(false);
    }
  };

  const acceptRouteSuggestion = async (routeKey: string, cwdOverride?: string): Promise<void> => {
    if (isNew || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.acceptWebhookRoute(
        id,
        routeKey,
        cwdOverride !== undefined ? { cwd: cwdOverride } : {},
      );
      setRouteCache(res.webhook.routeCache ?? []);
      if (res.webhook.config.type === 'bamboo') {
        setPlanMap(
          res.webhook.config.planMap.map((e) => ({
            id: crypto.randomUUID(),
            planKey: e.planKey,
            cwd: e.cwd,
            hostId: e.hostId,
          })),
        );
        if (res.webhook.config.planMap.length > 0) setDirectoryMode('auto-map');
      } else if (
        res.webhook.config.type === 'forgejo-actions' ||
        res.webhook.config.type === 'forgejo-issue'
      ) {
        setRepoMap(
          res.webhook.config.repoMap.map((e) => ({
            id: crypto.randomUUID(),
            repo: e.repo,
            cwd: e.cwd,
            hostId: e.hostId,
          })),
        );
        if (res.webhook.config.repoMap.length > 0) setDirectoryMode('auto-map');
      } else {
        setProjectMap(
          res.webhook.config.projectMap.map((e) => ({
            id: crypto.randomUUID(),
            projectKey: e.projectKey,
            cwd: e.cwd,
            hostId: e.hostId,
          })),
        );
        if (res.webhook.config.projectMap.length > 0) setDirectoryMode('auto-map');
      }
      await loadDeliveries();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not accept route suggestion.');
    } finally {
      setBusy(false);
    }
  };

  const dismissRouteSuggestion = async (routeKey: string): Promise<void> => {
    if (isNew || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.dismissWebhookRoute(id, routeKey);
      setRouteCache(res.webhook.routeCache ?? []);
      await loadDeliveries();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not dismiss route suggestion.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.deleteWebhook(id);
      onDone();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not delete the webhook.');
      setBusy(false);
    }
  };

  /** PA-171: the remote host's name, preferring the directory's, then the routing list's. */
  const deliveryHostLabel = (hubHostId: string): string => remoteHosts?.label(hubHostId) ?? hostLabel(hubHostId);

  const openDelivery = (d: WebhookDelivery): void => {
    // PA-171 first: a dispatched delivery's ids are ids on *that* host, so
    // opening them here would show this host's session of the same id, or none.
    if (d.remoteHostId !== null) {
      const route = remoteDeliveryRoute(d);
      const routingId = remoteHosts?.routingId(d.remoteHostId) ?? null;
      if (route !== null && routingId !== null) remoteHosts?.open(routingId, route);
      return;
    }
    // PA-10: a Pocket Agent delivery has exactly one place to go and no tiers
    // to fall back through — the chat *is* the transcript, live or finished —
    // so it is checked first and independently of the session rule below.
    if (d.plannerChatId) {
      onOpenPlannerChat(d.plannerChatId);
      return;
    }
    // The same three-tier rule the cron run list uses: prefer the session, since
    // `GET /api/sessions/:id/history` resolves for every agent, live or
    // finished. The conversation id is the fallback for when the session row has
    // been pruned, and only resolves for claude.
    if (d.sessionId) onOpenSession(d.sessionId);
    else if (d.agentSessionId) onOpenChat(d.agentSessionId);
  };

  const insertVar = (varName: string): void => {
    setPromptTemplate((prev) => `${prev}{{${varName}}}`);
  };

  const visibleDeliveries = showNoise
    ? deliveries
    : deliveries.filter((d) => !DID_NOT_RUN.has(d.status));

  // ---- Navigation Index for sections ---------------------------------------
  const [activeSection, setActiveSection] = useState('section-webhook');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const navSections = useMemo<{ id: string; title: string; icon: IconName }[]>(() => {
    const list: { id: string; title: string; icon: IconName }[] = [
      { id: 'section-webhook', title: 'Webhook', icon: 'webhook' },
    ];
    if (!isNew && deliveryPath !== null) {
      list.push({ id: 'section-endpoint', title: 'Endpoint', icon: 'link' });
    }
    list.push(
      { id: 'section-filter', title: 'Filter', icon: 'folder' },
      { id: 'section-prompt', title: 'Prompt', icon: 'compose' },
      { id: 'section-conversation', title: 'Conversation', icon: 'terminal' },
      { id: 'section-project', title: 'Project directory', icon: 'folder' },
    );
    if (directoryMode === 'auto-map') {
      list.push({ id: 'section-automap', title: 'Project routing', icon: 'folder' });
    }
    list.push(
      { id: 'section-agent-model', title: 'Agent & model', icon: 'code' },
      ...(type === 'jira'
        ? [
            { id: 'section-review-loop', title: 'Review loop', icon: 'code' as IconName },
            {
              id: 'section-epic-orchestration',
              title: 'Epic orchestration',
              icon: 'code' as IconName,
            },
          ]
        : type === 'forgejo-actions' || type === 'bamboo'
          ? [
              {
                id: 'section-push-routing',
                title: 'Push-session routing',
                icon: 'terminal' as IconName,
              },
            ]
          : []),
      { id: 'section-approvals', title: 'Approvals', icon: 'shield' },
    );
    if (!isNew) {
      list.push({ id: 'section-deliveries', title: 'Deliveries', icon: 'terminal' });
    }
    return list;
  }, [isNew, deliveryPath, directoryMode, type]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleScroll = (): void => {
      const sectionElements = navSections
        .map((s) => ({ id: s.id, el: document.getElementById(s.id) }))
        .filter((s): s is { id: string; el: HTMLElement } => s.el !== null);

      if (sectionElements.length === 0 || !sectionElements[0]) return;

      const containerTop = container.getBoundingClientRect().top;
      let current = sectionElements[0].id;

      for (const section of sectionElements) {
        const rect = section.el.getBoundingClientRect();
        // Highlight if the section top is near the top of viewport / container
        if (rect.top - containerTop <= 160) {
          current = section.id;
        }
      }

      setActiveSection(current);
    };

    container.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();
    return () => container.removeEventListener('scroll', handleScroll);
  }, [navSections]);

  const scrollToSection = (sectionId: string): void => {
    setActiveSection(sectionId);
    const el = document.getElementById(sectionId);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleExport = (): void => {
    exportToJsonFile(
      'webhook',
      {
        name,
        slug: slug || undefined,
        enabled,
        config:
          type === 'bamboo'
            ? {
                type: 'bamboo' as const,
                filter: bambooFilter,
                planMap: effectivePlanMap,
                promptTemplateMap: effectiveBambooPromptTemplateMap,
                ...(pushRoutingEnabled || hadSavedPushRouting
                  ? { pushSessionRouting: buildPushSessionRoutingPayload() }
                  : {}),
              }
            : type === 'forgejo-actions'
              ? {
                  type: 'forgejo-actions' as const,
                  filter: forgejoActionsFilter,
                  repoMap: effectiveRepoMap,
                  promptTemplateMap: effectiveForgejoActionsPromptTemplateMap,
                  ...(pushRoutingEnabled || hadSavedPushRouting
                    ? { pushSessionRouting: buildPushSessionRoutingPayload() }
                    : {}),
                }
              : type === 'forgejo-issue'
                ? {
                    type: 'forgejo-issue' as const,
                    filter: forgejoIssueFilter,
                    repoMap: effectiveRepoMap,
                    promptTemplateMap: effectiveForgejoIssuePromptTemplateMap,
                  }
                : {
                    type: 'jira' as const,
                    filter,
                    projectMap: effectiveProjectMap,
                    promptTemplateMap: effectivePromptTemplateMap,
                    ...(reviewLoopEnabled || hadSavedReviewLoop
                      ? { reviewLoop: buildReviewLoopPayload() }
                      : {}),
                    ...(epicOrchEnabled || hadSavedEpicOrch
                      ? { epicOrchestration: buildEpicOrchestrationPayload() }
                      : {}),
                  },
        authMode,
        cwd,
        agent,
        worktreeMode: isPocketAgent ? ('none' as CronWorktreeMode) : worktreeMode,
        model: model.trim() === '' ? null : model.trim(),
        effort: isPocketAgent || effort.trim() === '' ? null : effort.trim(),
        skipPermissions,
        autoSelectAgentModel,
        promptTemplate,
        conversationMode,
        overlapPolicy,
        directoryPolicy,
        skipQueueLabelEnabled,
        agentIdentity: agentIdentity.trim(),
        autoRoute,
        maxConcurrent,
        storePayloads,
      },
      name,
    );
  };

  const { trigger: triggerImport, fileInputProps } = useJsonImport<WebhookExportData>({
    expectedKind: 'webhook',
    onSuccess: ({ data: imported }) => {
      setError(null);
      setSaveStatus({ type: 'success', message: 'Webhook configuration imported.' });
      setName(imported.name);
      if (imported.slug) setSlug(imported.slug);
      if (imported.enabled !== undefined) setEnabled(imported.enabled);
      if (imported.config) {
        if (imported.config.type === 'bamboo') {
          setType('bamboo');
          if (imported.config.filter?.planKeys) setPlanKeys(imported.config.filter.planKeys.join(', '));
          if (imported.config.filter?.buildStates) setBuildStates(imported.config.filter.buildStates);
          if (imported.config.filter?.notificationTypes) setNotificationTypes(imported.config.filter.notificationTypes.join(', '));
          if (imported.config.filter?.excludeTriggerReasons) setExcludeTriggerReasons(imported.config.filter.excludeTriggerReasons.join(', '));
          if (imported.config.planMap && imported.config.planMap.length > 0) {
            setDirectoryMode('auto-map');
            setPlanMap(imported.config.planMap.map((m) => ({ id: crypto.randomUUID(), ...m })));
          } else {
            setDirectoryMode('workspace');
          }
          if (imported.config.promptTemplateMap && imported.config.promptTemplateMap.length > 0) {
            setPromptTemplateMode('by-issue-type');
            setBambooPromptTemplateMap(imported.config.promptTemplateMap.map((m) => ({ id: crypto.randomUUID(), ...m })));
          } else {
            setPromptTemplateMode('single');
          }
          if (imported.config.pushSessionRouting) {
            const pr = imported.config.pushSessionRouting;
            setHadSavedPushRouting(true);
            setPushRoutingEnabled(pr.enabled);
            setPushRoutingMaxAttempts(pr.maxAutoFixAttempts ?? DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS);
            setPushRoutingMaxAgeMinutes(pr.maxPushAgeMinutes ?? DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES);
            setPushRoutingAttachLogs(pr.attachFailureLogs ?? true);
            setPushRoutingWhenBusy(pr.whenBusy ?? 'fallback');
          } else {
            setHadSavedPushRouting(false);
            setPushRoutingEnabled(false);
          }
        } else if (imported.config.type === 'forgejo-actions') {
          setType('forgejo-actions');
          if (imported.config.filter?.repositories) setForgejoRepositories(imported.config.filter.repositories.join(', '));
          if (imported.config.filter?.workflows) setForgejoWorkflows(imported.config.filter.workflows.join(', '));
          if (imported.config.filter?.branches) setForgejoBranches(imported.config.filter.branches.join(', '));
          if (imported.config.filter?.buildStates) setForgejoBuildStates(imported.config.filter.buildStates);
          if (imported.config.filter?.excludeActors) setForgejoExcludeActors(imported.config.filter.excludeActors.join(', '));
          if (imported.config.repoMap && imported.config.repoMap.length > 0) {
            setDirectoryMode('auto-map');
            setRepoMap(imported.config.repoMap.map((m) => ({ id: crypto.randomUUID(), ...m })));
          } else {
            setDirectoryMode('workspace');
          }
          if (imported.config.promptTemplateMap && imported.config.promptTemplateMap.length > 0) {
            setPromptTemplateMode('by-issue-type');
            setForgejoActionsPromptTemplateMap(
              imported.config.promptTemplateMap.map((m) => ({ id: crypto.randomUUID(), ...m })),
            );
          } else {
            setPromptTemplateMode('single');
          }
          if (imported.config.pushSessionRouting) {
            const pr = imported.config.pushSessionRouting;
            setHadSavedPushRouting(true);
            setPushRoutingEnabled(pr.enabled);
            setPushRoutingMaxAttempts(pr.maxAutoFixAttempts ?? DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS);
            setPushRoutingMaxAgeMinutes(pr.maxPushAgeMinutes ?? DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES);
            setPushRoutingAttachLogs(pr.attachFailureLogs ?? true);
            setPushRoutingWhenBusy(pr.whenBusy ?? 'fallback');
          } else {
            setHadSavedPushRouting(false);
            setPushRoutingEnabled(false);
          }
        } else if (imported.config.type === 'forgejo-issue') {
          setType('forgejo-issue');
          if (imported.config.filter?.events) setForgejoIssueEvents(imported.config.filter.events);
          if (imported.config.filter?.repositories) setForgejoRepositories(imported.config.filter.repositories.join(', '));
          if (imported.config.filter?.assignees) setAssignees(imported.config.filter.assignees.join(', '));
          if (imported.config.filter?.labels) setLabels(imported.config.filter.labels.join(', '));
          if (imported.config.filter?.labelMode) setLabelMode(imported.config.filter.labelMode);
          if (imported.config.filter?.states) setForgejoIssueStates(imported.config.filter.states);
          if (imported.config.filter?.excludeActors) setExcludeActors(imported.config.filter.excludeActors.join(', '));
          setEchoGraceSeconds(imported.config.filter?.echoGraceSeconds ?? DEFAULT_ECHO_GRACE_SECONDS);
          setForgejoIncludePrComments(imported.config.filter?.includePullRequestComments ?? false);
          if (imported.config.repoMap && imported.config.repoMap.length > 0) {
            setDirectoryMode('auto-map');
            setRepoMap(imported.config.repoMap.map((m) => ({ id: crypto.randomUUID(), ...m })));
          } else {
            setDirectoryMode('workspace');
          }
          if (imported.config.promptTemplateMap && imported.config.promptTemplateMap.length > 0) {
            setPromptTemplateMode('by-issue-type');
            setForgejoIssuePromptTemplateMap(
              imported.config.promptTemplateMap.map((m) => ({ id: crypto.randomUUID(), ...m })),
            );
          } else {
            setPromptTemplateMode('single');
          }
        } else {
          setType('jira');
          if (imported.config.filter?.events) setEvents(imported.config.filter.events);
          if (imported.config.filter?.projectKeys) setProjectKeys(imported.config.filter.projectKeys.join(', '));
          if (imported.config.filter?.issueTypes) setIssueTypes(imported.config.filter.issueTypes.join(', '));
          if (imported.config.filter?.assignees) setAssignees(imported.config.filter.assignees.join(', '));
          if (imported.config.filter?.changedFields) setChangedFields(imported.config.filter.changedFields.join(', '));
          if (imported.config.filter?.labels) setLabels(imported.config.filter.labels.join(', '));
          if (imported.config.filter?.labelMode) setLabelMode(imported.config.filter.labelMode);
          if (imported.config.filter?.excludeActors) setExcludeActors(imported.config.filter.excludeActors.join(', '));
          setEchoGraceSeconds(imported.config.filter?.echoGraceSeconds ?? DEFAULT_ECHO_GRACE_SECONDS);
          if (imported.config.projectMap && imported.config.projectMap.length > 0) {
            setDirectoryMode('auto-map');
            setProjectMap(imported.config.projectMap.map((m) => ({ id: crypto.randomUUID(), ...m })));
          } else {
            setDirectoryMode('workspace');
          }
          if (imported.config.promptTemplateMap && imported.config.promptTemplateMap.length > 0) {
            setPromptTemplateMode('by-issue-type');
            setPromptTemplateMap(imported.config.promptTemplateMap.map((m) => ({ id: crypto.randomUUID(), ...m })));
          } else {
            setPromptTemplateMode('single');
          }
          if (imported.config.reviewLoop) {
            const rl = imported.config.reviewLoop;
            setHadSavedReviewLoop(true);
            setReviewLoopEnabled(rl.enabled);
            setReviewLoopTriggerLabel(rl.triggerLabel || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL);
            setReviewLoopOrchestratorAgent(
              rl.orchestratorAgent
                ? (parsePocketAgentId(rl.orchestratorAgent) ?? rl.orchestratorAgent)
                : '',
            );
            setReviewLoopOrchestratorModel(rl.orchestratorModel ?? '');
            setReviewLoopDefaultWorkerAgent(rl.defaultWorkerAgent ?? '');
            setReviewLoopDefaultWorkerModel(rl.defaultWorkerModel ?? '');
            setReviewLoopReviewers(
              (rl.reviewers ?? []).map((r) => ({
                id: crypto.randomUUID(),
                agent: r.agent,
                model: r.model ?? '',
              })),
            );
            setReviewLoopMaxRounds(rl.maxRounds ?? DEFAULT_REVIEW_LOOP_MAX_ROUNDS);
            setReviewLoopWorkersInheritSkipPermissions(rl.workersInheritSkipPermissions ?? false);
            setReviewLoopJiraMcpRegistryId(rl.jiraMcpRegistryId ?? '');
            setReviewLoopOrchestratorPrompt(rl.orchestratorPromptTemplate ?? '');
            setReviewLoopReviewPrompt(rl.reviewPromptTemplate ?? '');
          }
          if (imported.config.epicOrchestration) {
            const eo = imported.config.epicOrchestration;
            setHadSavedEpicOrch(true);
            setEpicOrchEnabled(eo.enabled);
            setEpicOrchReviewTriggerLabel(
              eo.reviewTriggerLabel || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL,
            );
            setEpicOrchOrchestratorAgent(
              eo.orchestratorAgent
                ? (parsePocketAgentId(eo.orchestratorAgent) ?? eo.orchestratorAgent)
                : '',
            );
            setEpicOrchOrchestratorModel(eo.orchestratorModel ?? '');
            setEpicOrchDefaultWorkerAgent(eo.defaultWorkerAgent ?? '');
            setEpicOrchDefaultWorkerModel(eo.defaultWorkerModel ?? '');
            setEpicOrchReviewers(
              (eo.reviewers ?? []).map((r) => ({
                id: crypto.randomUUID(),
                agent: r.agent,
                model: r.model ?? '',
              })),
            );
            setEpicOrchMaxRounds(eo.maxRounds ?? DEFAULT_REVIEW_LOOP_MAX_ROUNDS);
            setEpicOrchWorkersInheritSkipPermissions(eo.workersInheritSkipPermissions ?? false);
            setEpicOrchJiraMcpRegistryId(eo.jiraMcpRegistryId ?? '');
            setEpicOrchLinkFieldId(eo.epicLinkFieldId || DEFAULT_EPIC_LINK_FIELD_ID);
            setEpicOrchOrchestratorPrompt(eo.orchestratorPromptTemplate ?? '');
            setEpicOrchReviewPrompt(eo.reviewPromptTemplate ?? '');
          }
        }
      }
      if (imported.authMode) setAuthMode(imported.authMode);
      if (imported.cwd) setCwd(imported.cwd);
      if (imported.agent) setAgent(imported.agent);
      if (imported.worktreeMode) setWorktreeMode(imported.worktreeMode);
      if (imported.model !== undefined) setModel(imported.model ?? '');
      if (imported.effort !== undefined) setEffort(imported.effort ?? '');
      if (imported.skipPermissions !== undefined) setSkipPermissions(imported.skipPermissions);
      if (imported.autoSelectAgentModel !== undefined) setAutoSelectAgentModel(imported.autoSelectAgentModel);
      if (imported.promptTemplate) setPromptTemplate(imported.promptTemplate);
      if (imported.conversationMode) setConversationMode(imported.conversationMode);
      if (imported.overlapPolicy) setOverlapPolicy(imported.overlapPolicy);
      if (imported.directoryPolicy) setDirectoryPolicy(imported.directoryPolicy);
      if (imported.skipQueueLabelEnabled !== undefined) setSkipQueueLabelEnabled(imported.skipQueueLabelEnabled);
      if (imported.agentIdentity !== undefined) setAgentIdentity(imported.agentIdentity);
      if (imported.autoRoute !== undefined) setAutoRoute(imported.autoRoute);
      if (imported.maxConcurrent !== undefined) setMaxConcurrent(imported.maxConcurrent);
      if (imported.storePayloads !== undefined) setStorePayloads(imported.storePayloads);
    },
    onError: (err) => {
      setError(err);
    },
  });

  const body = loading ? (
    <div className="settings-page webhook-editor-page">
      <div className="spinner">Loading…</div>
    </div>
  ) : (
    <div className="settings-page webhook-editor-page" ref={scrollContainerRef}>
      <input {...fileInputProps} />
      {error !== null && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      <div className="settings-header">
        <div className="settings-header-icon">
          <Icon name="webhook" size={26} />
        </div>
        <div className="settings-header-title">
          <h1>{isNew ? 'New webhook' : name || 'Webhook'}</h1>
          <p className="settings-header-sub">
            {type === 'bamboo'
              ? 'Starts an agent when Bamboo reports a build event.'
              : 'Starts an agent when Jira sends a matching issue event.'}
          </p>
        </div>
        <div className="settings-header-actions" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <button
            type="button"
            className="settings-close-btn"
            onClick={handleExport}
            title="Export webhook to JSON file"
          >
            <Icon name="download" size={14} />
            Export JSON
          </button>
          <button
            type="button"
            className="settings-close-btn"
            onClick={triggerImport}
            title="Import webhook from JSON file"
          >
            <Icon name="upload" size={14} />
            Import JSON
          </button>
        </div>
      </div>

      <div className="webhook-editor-layout">
        <div className="webhook-editor-main">

      <div id="section-webhook">
        <SectionCard title="Webhook" icon="webhook">
          <TextRow label="Name" value={name} busy={busy} placeholder="Triage new bugs" onChange={setName} />
          <TextRow
            label="Path"
            value={slug}
            busy={busy}
            mono
            placeholder={isNew ? 'left blank: generated from the name' : ''}
            help={
              slugProblem ??
              'The last part of the URL Jira posts to. Lowercase letters, digits and dashes.'
            }
            onChange={setSlug}
          />
          {/* Fixed at creation: changing it later would orphan the filter/map below. */}
          <SelectRowNative
            busy={busy || !isNew}
            label="Trigger"
            value={type}
            options={[
              { value: 'jira', label: 'Jira issue events' },
              { value: 'bamboo', label: 'Bamboo build events' },
              { value: 'forgejo-actions', label: 'Forgejo build events (Actions)' },
              { value: 'forgejo-issue', label: 'Forgejo issue events' },
            ]}
            help={!isNew ? 'Cannot be changed once a webhook is created.' : undefined}
            onChange={(v) => {
              const next = v as WebhookType;
              setType(next);
              const defaultTemplates = new Set([
                DEFAULT_JIRA_PROMPT_TEMPLATE,
                DEFAULT_BAMBOO_PROMPT_TEMPLATE,
                DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE,
                DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE,
              ]);
              // Swap the still-untouched default template to the new type's own —
              // but leave anything the operator actually typed alone.
              setPromptTemplate((prev) =>
                defaultTemplates.has(prev)
                  ? next === 'bamboo'
                    ? DEFAULT_BAMBOO_PROMPT_TEMPLATE
                    : next === 'forgejo-actions'
                      ? DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE
                      : next === 'forgejo-issue'
                        ? DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE
                        : DEFAULT_JIRA_PROMPT_TEMPLATE
                  : prev,
              );
              // Bamboo cannot compute a request signature — only bearer works.
              if (next === 'bamboo' && authMode === 'hmac') setAuthMode('bearer');
            }}
          />
          <SelectRowNative
            busy={busy}
            label="Authentication"
            value={authMode}
            options={
              type === 'bamboo'
                ? [{ value: 'bearer', label: 'Bearer token' }]
                : [
                    { value: 'hmac', label: 'Signature (recommended)' },
                    { value: 'bearer', label: 'Bearer token' },
                  ]
            }
            help={
              type === 'bamboo'
                ? 'Bamboo can only send a static custom header, not a computed signature — bearer is the only option that can work.'
                : authMode === 'hmac'
                  ? isForgejoType
                    ? 'Forgejo signs each request with the secret (X-Forgejo-Signature / X-Hub-Signature-256). Only a sender holding the secret can produce a valid body.'
                    : 'Jira signs each request with the secret. Only a sender holding the secret can produce a valid body.'
                  : 'A token in a header. It proves who sent the request but nothing about the payload, and it lands in every proxy log along the way.'
            }
            onChange={(v) => setAuthMode(v as 'hmac' | 'bearer')}
          />
          {authMode === 'bearer' && type !== 'bamboo' && (
            <div className="warn-callout" role="alert">
              A bearer token authenticates nothing about the body: anyone holding it can send any
              payload at all. Prefer a signature unless the sender cannot produce one.
            </div>
          )}
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label">Enabled</label>
                <p className="transport-hint">
                  When off, the URL answers exactly as if it did not exist, so nothing can tell
                  whether the webhook is paused or gone.
                </p>
              </div>
              <div className="settings-row-control">
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={busy}
                    onChange={(e) => setEnabled(e.target.checked)}
                    aria-label="Enabled"
                  />
                  <span className="switch-track" />
                </label>
              </div>
            </div>
          </div>
        </SectionCard>
      </div>

      {!isNew && deliveryPath !== null && (
        <div id="section-endpoint">
          <SectionCard title="Endpoint" icon="link">
            <SecretReveal
              deliveryPath={deliveryPath}
              secret={secret}
              token={token}
              authMode={authMode}
              firstDeliveryAt={firstDeliveryAt}
              onReveal={async () => {
                const res = await api.revealWebhookSecret(id);
                setSecret(res.secret);
                setToken(res.token ?? null);
              }}
              onRotate={async () => {
                const res = await api.rotateWebhookSecret(id);
                setSecret(res.secret);
                setToken(res.token ?? null);
              }}
            />
            {/* The accurate description of what was just built, on the screen
                where it was built — not in the README. */}
            <p className="transport-hint">
              Anyone who can reach this URL and knows the secret can start an agent on this machine
              {skipPermissions ? ', with every tool approval bypassed.' : '.'}
            </p>
            {type === 'bamboo' && (
              // Unlike Jira, Bamboo does not POST a fixed shape — the operator has
              // to paste a body template into Bamboo's own webhook admin screen.
              // This is the one thing that page needs and Jira's editor never did.
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Set this up in Bamboo</label>
                  <p className="transport-hint">
                    Create a webhook notification on the Bamboo plan (or globally) pointed at the URL above, set
                    its notification to <strong>&ldquo;All Builds Completed&rdquo;</strong> (this
                    webhook&rsquo;s own filter below decides which builds actually run — narrowing
                    in Bamboo too is supported, but can make a webhook go quiet with no error if the
                    two disagree), add the header{' '}
                    <code>Authorization: Bearer {token ?? '<token — reveal above>'}</code>.
                    You can select Bamboo&rsquo;s built-in <strong>&ldquo;Build webhook&rdquo;</strong> template,
                    or use this custom payload body:
                  </p>
                </div>
                <div className="hook-preview-wrap">
                  <pre className="hook-preview">{BAMBOO_WEBHOOK_TEMPLATE}</pre>
                  <CopyButton text={BAMBOO_WEBHOOK_TEMPLATE} label="Copy Bamboo webhook template" />
                </div>
              </div>
            )}
            {type === 'forgejo-actions' && (
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Set this up in Forgejo (15.0+)</label>
                  <p className="transport-hint">
                    In your Forgejo repository or organization go to{' '}
                    <strong>Settings → Webhooks → Add Webhook → Forgejo</strong>:
                    set <strong>Target URL</strong> to the URL above,{' '}
                    <strong>HTTP Method</strong> to <code>POST</code>,{' '}
                    <strong>POST Content Type</strong> to <code>application/json</code>,{' '}
                    {authMode === 'hmac'
                      ? 'paste the Secret above into the Secret field (Forgejo signs with X-Forgejo-Signature / X-Hub-Signature-256), '
                      : 'set Authorization Header to Bearer <token>, '}
                    and under <strong>Trigger On → Custom Events</strong> enable{' '}
                    <strong>Action run failure</strong> and <strong>Action run recover</strong>{' '}
                    (first success after failure).
                  </p>
                </div>
              </div>
            )}
            {type === 'forgejo-issue' && (
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Set this up in Forgejo (15.0+)</label>
                  <p className="transport-hint">
                    In your Forgejo repository or organization go to{' '}
                    <strong>Settings → Webhooks → Add Webhook → Forgejo</strong>:
                    set <strong>Target URL</strong> to the URL above,{' '}
                    <strong>HTTP Method</strong> to <code>POST</code>,{' '}
                    <strong>POST Content Type</strong> to <code>application/json</code>,{' '}
                    {authMode === 'hmac'
                      ? 'paste the Secret above into the Secret field (Forgejo signs with X-Forgejo-Signature / X-Hub-Signature-256), '
                      : 'set Authorization Header to Bearer <token>, '}
                    and under <strong>Trigger On → Custom Events</strong> enable{' '}
                    <strong>Issues</strong>, <strong>Issue Assign</strong>,{' '}
                    <strong>Issue Label</strong>, and <strong>Issue Comment</strong>.
                  </p>
                </div>
              </div>
            )}
          </SectionCard>
        </div>
      )}

      <div id="section-filter">
        <SectionCard
          title="Which deliveries run"
          icon="folder"
          desc="Every field left empty means “match anything”."
        >
          {type === 'bamboo' ? (
            <>
              <TextRow
                label="Plan keys"
                value={planKeys}
                busy={busy}
                mono
                placeholder="EM-EM"
                help="Comma-separated Bamboo plan keys. Empty matches every plan."
                onChange={setPlanKeys}
              />
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Build state</label>
                  <p className="transport-hint">
                    The primary control — Bamboo can be configured to send every build
                    (recommended) and let this decide what runs, or narrow the notification
                    Bamboo sends itself.
                  </p>
                </div>
                <div className="toggle-chip-group">
                  {BUILD_STATE_CHOICES.map((s) => {
                    const on = buildStates.includes(s);
                    return (
                      <button
                        key={s}
                        type="button"
                        className={`toggle-chip${on ? ' active' : ''}`}
                        disabled={busy}
                        aria-pressed={on}
                        onClick={() =>
                          setBuildStates((prev) =>
                            on ? prev.filter((v) => v !== s) : [...prev, s],
                          )
                        }
                      >
                        {s}
                      </button>
                    );
                  })}
                </div>
              </div>
              <TextRow
                label="Notification types"
                value={notificationTypes}
                busy={busy}
                placeholder="Plan status changed"
                help="Comma-separated, matched against Bamboo's own notification description. Empty matches any."
                onChange={setNotificationTypes}
              />
              <TextRow
                label="Ignore trigger"
                value={excludeTriggerReasons}
                busy={busy}
                placeholder="agent-bot"
                help="Comma-separated text to exclude, matched against the fuller trigger wording (which can include a commit message) — e.g. this agent's own commits, so a fix it pushes doesn't re-trigger this webhook."
                onChange={setExcludeTriggerReasons}
              />
              {bambooFilterIsEmpty && (
                <div className="warn-callout" role="alert">
                  Nothing is filtered. This will start an agent for every build event on every plan
                  Bamboo sends to this webhook.
                </div>
              )}
            </>
          ) : type === 'forgejo-actions' ? (
            <>
              <TextRow
                label="Repositories"
                value={forgejoRepositories}
                busy={busy}
                mono
                placeholder="owner/repo"
                help="Comma-separated Forgejo repositories (owner/repo). Empty matches every repository."
                onChange={setForgejoRepositories}
              />
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Build state</label>
                  <p className="transport-hint">
                    Default: Failed and Recovered (first success after failure, from Forgejo&rsquo;s
                    native action_run_failure and action_run_recover events).
                  </p>
                </div>
                <div className="toggle-chip-group">
                  {FORGEJO_BUILD_STATE_CHOICES.map((s) => {
                    const on = forgejoBuildStates.includes(s);
                    return (
                      <button
                        key={s}
                        type="button"
                        className={`toggle-chip${on ? ' active' : ''}`}
                        disabled={busy}
                        aria-pressed={on}
                        onClick={() =>
                          setForgejoBuildStates((prev) =>
                            on ? prev.filter((v) => v !== s) : [...prev, s],
                          )
                        }
                      >
                        {s === 'Recovered' ? 'Recovered (first success)' : s}
                      </button>
                    );
                  })}
                </div>
              </div>
              <TextRow
                label="Workflows"
                value={forgejoWorkflows}
                busy={busy}
                mono
                placeholder="build-image.yml, ci.yml"
                help="Comma-separated workflow filenames/IDs. Empty matches every workflow."
                onChange={setForgejoWorkflows}
              />
              <TextRow
                label="Branches"
                value={forgejoBranches}
                busy={busy}
                mono
                placeholder="main, master"
                help="Comma-separated branch names. Empty matches every branch."
                onChange={setForgejoBranches}
              />
              <TextRow
                label="Ignore actors"
                value={forgejoExcludeActors}
                busy={busy}
                placeholder="bot-user"
                help="Optional comma-separated usernames/names to ignore."
                onChange={setForgejoExcludeActors}
              />
              {forgejoActionsFilterIsEmpty && (
                <div className="warn-callout" role="alert">
                  Nothing is filtered. This will start an agent for every Forgejo Actions run event
                  sent to this webhook.
                </div>
              )}
            </>
          ) : type === 'forgejo-issue' ? (
            <>
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Events</label>
                  <p className="transport-hint">
                    Toggle which Forgejo issue and comment events trigger this webhook. Empty matches
                    every issue event.
                  </p>
                </div>
                <div className="toggle-chip-group">
                  {FORGEJO_ISSUE_EVENT_CHOICES.map((ev) => {
                    const on = forgejoIssueEvents.includes(ev.value);
                    return (
                      <button
                        key={ev.value}
                        type="button"
                        className={`toggle-chip${on ? ' active' : ''}`}
                        disabled={busy}
                        aria-pressed={on}
                        onClick={() =>
                          setForgejoIssueEvents((prev) =>
                            on ? prev.filter((v) => v !== ev.value) : [...prev, ev.value],
                          )
                        }
                      >
                        {ev.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <TextRow
                label="Repositories"
                value={forgejoRepositories}
                busy={busy}
                mono
                placeholder="owner/repo"
                help="Comma-separated Forgejo repositories (owner/repo). Empty matches every repository."
                onChange={setForgejoRepositories}
              />
              <div className="settings-row settings-row-stacked">
                <div className="settings-row-info">
                  <label className="settings-row-label">Issue state</label>
                  <p className="transport-hint">Leave unselected to match both open and closed issues.</p>
                </div>
                <div className="toggle-chip-group">
                  {FORGEJO_ISSUE_STATE_CHOICES.map((s) => {
                    const on = forgejoIssueStates.includes(s);
                    return (
                      <button
                        key={s}
                        type="button"
                        className={`toggle-chip${on ? ' active' : ''}`}
                        disabled={busy}
                        aria-pressed={on}
                        onClick={() =>
                          setForgejoIssueStates((prev) =>
                            on ? prev.filter((v) => v !== s) : [...prev, s],
                          )
                        }
                      >
                        {s}
                      </button>
                    );
                  })}
                </div>
              </div>
              <TextRow
                label="Assignees"
                value={assignees}
                busy={busy}
                placeholder="bamboozen"
                help="Comma-separated Forgejo usernames or display names. Empty matches any assignee (including unassigned)."
                onChange={setAssignees}
              />
              <TextRow
                label="Required labels"
                value={labels}
                busy={busy}
                placeholder="agent-ready"
                help="Comma-separated labels. The primary control on who can trigger an agent."
                onChange={setLabels}
              />
              {csvToList(labels).length > 1 && (
                <SelectRowNative
                  busy={busy}
                  label="Label match"
                  value={labelMode}
                  options={[
                    { value: 'any', label: 'Any of those labels' },
                    { value: 'all', label: 'All of those labels' },
                  ]}
                  onChange={(v) => setLabelMode(v as 'any' | 'all')}
                />
              )}
              <TextRow
                label="Suppress echoes from"
                value={excludeActors}
                busy={busy}
                placeholder="bamboozen"
                help="Comma-separated agent/bot usernames or display names whose self-echoes are dropped while a run for the same issue is open or recently settled."
                onChange={setExcludeActors}
              />
              {csvToList(excludeActors).length > 0 && (
                <NumberRow
                  label="Echo grace window (seconds)"
                  value={echoGraceSeconds}
                  min={0}
                  max={MAX_ECHO_GRACE_SECONDS}
                  busy={busy}
                  help="How long after a run settles that events from those actors on the same issue are still suppressed as echoes."
                  onChange={setEchoGraceSeconds}
                />
              )}
              <div className="settings-row">
                <div className="settings-row-main">
                  <div className="settings-row-info">
                    <label className="settings-row-label">Include pull request comments</label>
                    <p className="transport-hint">
                      Forgejo fires issue_comment for PR conversations too. Off by default so only
                      issues trigger this webhook.
                    </p>
                  </div>
                  <div className="settings-row-control">
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={forgejoIncludePrComments}
                        disabled={busy}
                        onChange={(e) => setForgejoIncludePrComments(e.target.checked)}
                        aria-label="Include pull request comments"
                      />
                      <span className="switch-track" />
                    </label>
                  </div>
                </div>
              </div>
              {forgejoIssueFilterIsEmpty && (
                <div className="warn-callout" role="alert">
                  Nothing is filtered. This will start an agent for every Forgejo issue event sent
                  to this webhook.
                </div>
              )}
            </>
          ) : (
            <>
          <div className="settings-row settings-row-stacked">
            <div className="settings-row-info">
              <label className="settings-row-label">Events</label>
              <p className="transport-hint">
                Pick from the dropdown to add one; empty matches every event Jira can send.
              </p>
            </div>
            <select
              className="settings-select"
              value=""
              disabled={busy || events.length >= EVENT_CHOICES.length}
              aria-label="Add a Jira event"
              onChange={(e) => {
                const value = e.target.value;
                if (value === '') return;
                setEvents((prev) => (prev.includes(value) ? prev : [...prev, value]));
              }}
            >
              <option value="">
                {events.length >= EVENT_CHOICES.length ? 'All events added' : 'Add an event…'}
              </option>
              {EVENT_CHOICES.filter((choice) => !events.includes(choice.value)).map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
            {events.length > 0 && (
              <div className="chip-list" role="list" aria-label="Selected events">
                {events.map((value) => {
                  const choice = EVENT_CHOICES.find((c) => c.value === value);
                  return (
                    <span key={value} className="chip chip-removable" role="listitem">
                      {choice?.label ?? value}
                      <button
                        type="button"
                        className="chip-remove-btn"
                        disabled={busy}
                        aria-label={`Remove ${choice?.label ?? value}`}
                        onClick={() => setEvents((prev) => prev.filter((e) => e !== value))}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
          <TextRow
            label="Project keys"
            value={projectKeys}
            busy={busy}
            mono
            placeholder="ENG, PLAT"
            help="Comma-separated. Empty matches every project."
            onChange={setProjectKeys}
          />
          <TextRow
            label="Issue types"
            value={issueTypes}
            busy={busy}
            placeholder="Bug, Incident"
            help="Comma-separated. Empty matches every type."
            onChange={setIssueTypes}
          />
          <TextRow
            label="Assignee"
            value={assignees}
            busy={busy}
            placeholder="Grace Hopper"
            help="Comma-separated display names. Empty matches any assignee, including unassigned."
            onChange={setAssignees}
          />
          <TextRow
            label="Required labels"
            value={labels}
            busy={busy}
            placeholder="agent-ready"
            help="Worth more than every other control here: it narrows the trigger from “anyone who can comment on a ticket” to “anyone who can label this project”."
            onChange={setLabels}
          />
          {csvToList(labels).length > 1 && (
            <SelectRowNative
              busy={busy}
              label="Label match"
              value={labelMode}
              options={[
                { value: 'any', label: 'Any one of them' },
                { value: 'all', label: 'All of them' },
              ]}
              onChange={(v) => setLabelMode(v as 'any' | 'all')}
            />
          )}
          {events.includes('jira:issue_updated') && (
            <TextRow
              label="Changed field"
              value={changedFields}
              busy={busy}
              placeholder="status, assignee"
              help="Read from the event’s changelog, so this can never match an issue being created — a creation has no changelog."
              onChange={setChangedFields}
            />
          )}
          <TextRow
            label="Agent actors"
            value={excludeActors}
            busy={busy}
            placeholder="Agent Bot"
            help="Comma-separated display names or usernames of the shared agent Jira account(s). Events from these accounts are blocked as self-echoes while a webhook run for the same issue is open or within the grace period after it settles; events after that pass through the normal filter so a review comment from another session can resume the issue."
            onChange={setExcludeActors}
          />
          {csvToList(excludeActors).length > 0 && (
            <NumberRow
              label="Echo grace period"
              unit="seconds"
              value={echoGraceSeconds}
              min={0}
              max={MAX_ECHO_GRACE_SECONDS}
              busy={busy}
              help="How long after a webhook run for an issue settles that events from an agent actor on that issue are still dropped as echoes, covering Jira’s delivery latency. Set to 0 to block only while a run is open."
              onChange={setEchoGraceSeconds}
            />
          )}
          {filterIsEmpty && (
            <div className="warn-callout" role="alert">
              Nothing is filtered. This will start an agent for every issue event in every project
              the Jira user can see.
            </div>
          )}
            </>
          )}
        </SectionCard>
      </div>

      <div id="section-prompt">
        <SectionCard title="Prompt" icon="compose">
          {type === 'jira' && (
            <TextRow
              label="Agent identity"
              value={agentIdentity}
              busy={busy}
              placeholder="Bamboozen"
              help="The Jira display name this webhook's own comments are posted under. {{comment.body}} assembles the whole comment thread so the agent doesn't need a separate tool call just to read the ticket — every other author's comment is included in full, but a comment matching this name (its own past comments) is shown as a short preview so several rounds of back-and-forth don't crowd out what a human wrote. Leave blank if unsure — nothing is trimmed."
              onChange={setAgentIdentity}
            />
          )}
          <SelectRowNative
            busy={busy}
            label="Template routing"
            value={promptTemplateMode}
            options={[
              { value: 'single', label: 'Single prompt template' },
              {
                value: 'by-issue-type',
                label:
                  type === 'bamboo' || type === 'forgejo-actions'
                    ? 'Auto pick by build state'
                    : type === 'forgejo-issue'
                      ? 'Auto pick by issue label'
                      : 'Auto pick by Jira issue type',
              },
            ]}
            help={
              promptTemplateMode === 'single'
                ? 'Every delivery uses the single template configured below.'
                : type === 'bamboo' || type === 'forgejo-actions'
                  ? 'Routes prompt templates by build state (or "All states" fallback).'
                  : type === 'forgejo-issue'
                    ? 'Routes prompt templates by Forgejo issue label (or "All labels" fallback).'
                    : 'Routes prompt templates by Jira issue type (or "All type" fallback).'
            }
            onChange={(v) => setPromptTemplateMode(v as 'single' | 'by-issue-type')}
          />

          {promptTemplateMode === 'single' ? (
            type === 'bamboo' ? (
              <>
                <SelectRowNative
                  busy={busy}
                  label="Template preset"
                  value={BAMBOO_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)?.id ?? 'custom'}
                  options={[
                    ...BAMBOO_PROMPT_TEMPLATES.map((p) => ({ value: p.id, label: p.name })),
                    { value: 'custom', label: 'Custom prompt template' },
                  ]}
                  help={
                    BAMBOO_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)?.description ??
                    'Custom prompt instructions for the agent.'
                  }
                  onChange={(val) => {
                    const found = BAMBOO_PROMPT_TEMPLATES.find((p) => p.id === val);
                    if (found) setPromptTemplate(found.template);
                  }}
                />
                <TextRow
                  label="Prompt template"
                  value={promptTemplate}
                  busy={busy}
                  multiline
                  rows={10}
                  onChange={setPromptTemplate}
                />
              </>
            ) : type === 'forgejo-actions' ? (
              <>
                <SelectRowNative
                  busy={busy}
                  label="Template preset"
                  value={
                    FORGEJO_ACTIONS_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)?.id ??
                    'custom'
                  }
                  options={[
                    ...FORGEJO_ACTIONS_PROMPT_TEMPLATES.map((p) => ({ value: p.id, label: p.name })),
                    { value: 'custom', label: 'Custom prompt template' },
                  ]}
                  help={
                    FORGEJO_ACTIONS_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)
                      ?.description ?? 'Custom prompt instructions for the agent.'
                  }
                  onChange={(val) => {
                    const found = FORGEJO_ACTIONS_PROMPT_TEMPLATES.find((p) => p.id === val);
                    if (found) setPromptTemplate(found.template);
                  }}
                />
                <TextRow
                  label="Prompt template"
                  value={promptTemplate}
                  busy={busy}
                  multiline
                  rows={10}
                  onChange={setPromptTemplate}
                />
              </>
            ) : type === 'forgejo-issue' ? (
              <>
                <SelectRowNative
                  busy={busy}
                  label="Template preset"
                  value={
                    FORGEJO_ISSUE_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)?.id ??
                    'custom'
                  }
                  options={[
                    ...FORGEJO_ISSUE_PROMPT_TEMPLATES.map((p) => ({ value: p.id, label: p.name })),
                    { value: 'custom', label: 'Custom prompt template' },
                  ]}
                  help={
                    FORGEJO_ISSUE_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)
                      ?.description ?? 'Custom prompt instructions for the agent.'
                  }
                  onChange={(val) => {
                    const found = FORGEJO_ISSUE_PROMPT_TEMPLATES.find((p) => p.id === val);
                    if (found) setPromptTemplate(found.template);
                  }}
                />
                <TextRow
                  label="Prompt template"
                  value={promptTemplate}
                  busy={busy}
                  multiline
                  rows={10}
                  onChange={setPromptTemplate}
                />
              </>
            ) : (
            <>
              <SelectRowNative
                busy={busy}
                label="Template preset"
                value={
                  JIRA_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)?.id ?? 'custom'
                }
                options={[
                  ...JIRA_PROMPT_TEMPLATES.map((p) => ({
                    value: p.id,
                    label: p.name,
                  })),
                  { value: 'custom', label: 'Custom prompt template' },
                ]}
                help={
                  JIRA_PROMPT_TEMPLATES.find((p) => p.template === promptTemplate)?.description ??
                  'Custom prompt instructions for the agent.'
                }
                onChange={(val) => {
                  const found = JIRA_PROMPT_TEMPLATES.find((p) => p.id === val);
                  if (found) {
                    setPromptTemplate(found.template);
                  }
                }}
              />
              <TextRow
                label="Prompt template"
                value={promptTemplate}
                busy={busy}
                multiline
                rows={10}
                onChange={setPromptTemplate}
              />
            </>
            )
          ) : type === 'bamboo' ? (
            <div className="settings-row settings-row-stacked">
              <div className="settings-row-info">
                <label className="settings-row-label">Build state template rules</label>
                <p className="transport-hint">
                  Incoming deliveries match build-state rules from top to bottom. Use &ldquo;All
                  states&rdquo; as the fallback template.
                </p>
              </div>
              {bambooPromptTemplateMap.length === 0 && (
                <p className="transport-hint">
                  No build-state prompt templates configured yet. Add at least one rule.
                </p>
              )}
              {bambooPromptTemplateMap.map((row) => (
                <div key={row.id} className="prompt-map-card">
                  <div className="prompt-map-header">
                    <select
                      className="settings-select prompt-map-type-select"
                      value={row.buildState}
                      disabled={busy}
                      aria-label="Build state selector"
                      onChange={(e) => updateBambooPromptTemplateRoute(row.id, { buildState: e.target.value })}
                    >
                      <option value="All states">All states (Fallback)</option>
                      <option value="Successful">Successful</option>
                      <option value="Failed">Failed</option>
                      <option value="Unknown">Unknown</option>
                    </select>
                    <select
                      className="settings-select prompt-map-preset-select"
                      value={BAMBOO_PROMPT_TEMPLATES.find((p) => p.template === row.promptTemplate)?.id ?? 'custom'}
                      disabled={busy}
                      aria-label="Prompt template preset"
                      onChange={(e) => {
                        const preset = BAMBOO_PROMPT_TEMPLATES.find((p) => p.id === e.target.value);
                        if (preset) updateBambooPromptTemplateRoute(row.id, { promptTemplate: preset.template });
                      }}
                    >
                      {BAMBOO_PROMPT_TEMPLATES.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                      <option value="custom">Custom template</option>
                    </select>
                    <button
                      type="button"
                      className="round-btn prompt-map-remove"
                      disabled={busy}
                      aria-label={`Remove mapping for ${row.buildState || 'blank'}`}
                      onClick={() => removeBambooPromptTemplateRoute(row.id)}
                    >
                      <Icon name="close" size={16} />
                    </button>
                  </div>
                  <textarea
                    className="settings-input settings-textarea prompt-map-textarea"
                    rows={6}
                    value={row.promptTemplate}
                    disabled={busy}
                    placeholder="Enter prompt template for this build state..."
                    aria-label={`Prompt template for ${row.buildState || 'build state'}`}
                    onChange={(e) => updateBambooPromptTemplateRoute(row.id, { promptTemplate: e.target.value })}
                  />
                </div>
              ))}
              <button type="button" disabled={busy} onClick={addBambooPromptTemplateRoute}>
                <Icon name="plus" size={16} />
                Add build state template
              </button>
              {bambooPromptTemplateMapDuplicate !== null && (
                <div className="warn-callout" role="alert">
                  Build state &quot;{bambooPromptTemplateMapDuplicate}&quot; is mapped more than once.
                </div>
              )}
            </div>
          ) : type === 'forgejo-actions' ? (
            <div className="settings-row settings-row-stacked">
              <div className="settings-row-info">
                <label className="settings-row-label">Build state template rules</label>
                <p className="transport-hint">
                  Incoming deliveries match build-state rules from top to bottom. Use &ldquo;All
                  states&rdquo; as the fallback template.
                </p>
              </div>
              {forgejoActionsPromptTemplateMap.length === 0 && (
                <p className="transport-hint">
                  No build-state prompt templates configured yet. Add at least one rule.
                </p>
              )}
              {forgejoActionsPromptTemplateMap.map((row) => (
                <div key={row.id} className="prompt-map-card">
                  <div className="prompt-map-header">
                    <select
                      className="settings-select prompt-map-type-select"
                      value={row.buildState}
                      disabled={busy}
                      aria-label="Build state selector"
                      onChange={(e) =>
                        updateForgejoActionsPromptTemplateRoute(row.id, { buildState: e.target.value })
                      }
                    >
                      <option value="All states">All states (Fallback)</option>
                      <option value="Failed">Failed</option>
                      <option value="Recovered">Recovered (first success)</option>
                      <option value="Successful">Successful</option>
                      <option value="Cancelled">Cancelled</option>
                    </select>
                    <select
                      className="settings-select prompt-map-preset-select"
                      value={
                        FORGEJO_ACTIONS_PROMPT_TEMPLATES.find((p) => p.template === row.promptTemplate)
                          ?.id ?? 'custom'
                      }
                      disabled={busy}
                      aria-label="Prompt template preset"
                      onChange={(e) => {
                        const preset = FORGEJO_ACTIONS_PROMPT_TEMPLATES.find(
                          (p) => p.id === e.target.value,
                        );
                        if (preset) {
                          updateForgejoActionsPromptTemplateRoute(row.id, {
                            promptTemplate: preset.template,
                          });
                        }
                      }}
                    >
                      {FORGEJO_ACTIONS_PROMPT_TEMPLATES.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                      <option value="custom">Custom template</option>
                    </select>
                    <button
                      type="button"
                      className="round-btn prompt-map-remove"
                      disabled={busy}
                      aria-label={`Remove mapping for ${row.buildState || 'blank'}`}
                      onClick={() => removeForgejoActionsPromptTemplateRoute(row.id)}
                    >
                      <Icon name="close" size={16} />
                    </button>
                  </div>
                  <textarea
                    className="settings-input settings-textarea prompt-map-textarea"
                    rows={6}
                    value={row.promptTemplate}
                    disabled={busy}
                    placeholder="Enter prompt template for this build state..."
                    aria-label={`Prompt template for ${row.buildState || 'build state'}`}
                    onChange={(e) =>
                      updateForgejoActionsPromptTemplateRoute(row.id, {
                        promptTemplate: e.target.value,
                      })
                    }
                  />
                </div>
              ))}
              <button type="button" disabled={busy} onClick={addForgejoActionsPromptTemplateRoute}>
                <Icon name="plus" size={16} />
                Add build state template
              </button>
              {forgejoActionsPromptTemplateMapDuplicate !== null && (
                <div className="warn-callout" role="alert">
                  Build state &quot;{forgejoActionsPromptTemplateMapDuplicate}&quot; is mapped more
                  than once.
                </div>
              )}
            </div>
          ) : type === 'forgejo-issue' ? (
            <div className="settings-row settings-row-stacked">
              <div className="settings-row-info">
                <label className="settings-row-label">Label template rules</label>
                <p className="transport-hint">
                  Incoming issues match label rules from top to bottom. Use &ldquo;All labels&rdquo;
                  as the fallback template.
                </p>
              </div>
              {forgejoIssuePromptTemplateMap.length === 0 && (
                <p className="transport-hint">
                  No label prompt templates configured yet. Add at least one rule.
                </p>
              )}
              {forgejoIssuePromptTemplateMap.map((row) => {
                const matchedPreset = FORGEJO_ISSUE_PROMPT_TEMPLATES.find(
                  (p) => p.template === row.promptTemplate,
                );
                return (
                  <div key={row.id} className="prompt-map-card">
                    <div className="prompt-map-header">
                      <input
                        type="text"
                        className="settings-input prompt-map-type-custom"
                        value={row.label}
                        placeholder="All labels, bug, enhancement, task…"
                        disabled={busy}
                        aria-label="Forgejo issue label"
                        onChange={(e) => {
                          const val = e.target.value;
                          const labelPreset = forgejoIssuePresetForLabel(val);
                          const replaceable =
                            matchedPreset !== undefined || row.promptTemplate.trim() === '';
                          updateForgejoIssuePromptTemplateRoute(
                            row.id,
                            labelPreset && replaceable
                              ? { label: val, promptTemplate: labelPreset.template }
                              : { label: val },
                          );
                        }}
                      />
                      <select
                        className="settings-select prompt-map-preset-select"
                        value={matchedPreset?.id ?? 'custom'}
                        disabled={busy}
                        aria-label="Prompt template preset"
                        onChange={(e) => {
                          const preset = FORGEJO_ISSUE_PROMPT_TEMPLATES.find(
                            (p) => p.id === e.target.value,
                          );
                          if (preset) {
                            updateForgejoIssuePromptTemplateRoute(row.id, {
                              promptTemplate: preset.template,
                            });
                          }
                        }}
                      >
                        {FORGEJO_ISSUE_PROMPT_TEMPLATES.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                        <option value="custom">Custom template</option>
                      </select>
                      <button
                        type="button"
                        className="round-btn prompt-map-remove"
                        disabled={busy}
                        aria-label={`Remove mapping for ${row.label || 'blank'}`}
                        onClick={() => removeForgejoIssuePromptTemplateRoute(row.id)}
                      >
                        <Icon name="close" size={16} />
                      </button>
                    </div>
                    <textarea
                      className="settings-input settings-textarea prompt-map-textarea"
                      rows={6}
                      value={row.promptTemplate}
                      disabled={busy}
                      placeholder="Enter prompt template for this label..."
                      aria-label={`Prompt template for ${row.label || 'label'}`}
                      onChange={(e) =>
                        updateForgejoIssuePromptTemplateRoute(row.id, {
                          promptTemplate: e.target.value,
                        })
                      }
                    />
                  </div>
                );
              })}
              <button type="button" disabled={busy} onClick={addForgejoIssuePromptTemplateRoute}>
                <Icon name="plus" size={16} />
                Add label template
              </button>
              {forgejoIssuePromptTemplateMapDuplicate !== null && (
                <div className="warn-callout" role="alert">
                  Label &quot;{forgejoIssuePromptTemplateMapDuplicate}&quot; is mapped more than
                  once.
                </div>
              )}
            </div>
          ) : (
            <div className="settings-row settings-row-stacked">
              <div className="settings-row-info">
                <label className="settings-row-label">Issue type template rules</label>
                <p className="transport-hint">
                  Incoming deliveries will match issue type rules from top to bottom. Use &ldquo;All type&rdquo; as the fallback template.
                </p>
              </div>
              {promptTemplateMap.length === 0 && (
                <p className="transport-hint">
                  No issue type prompt templates configured yet. Add at least one rule.
                </p>
              )}
              {promptTemplateMap.map((row) => {
                const knownIssueTypes = ['All type', 'Bug', 'Story', 'Task', 'Improvement', 'Incident', 'New Feature', 'Feature', 'Epic', 'Sub-task'];
                const isKnownType = knownIssueTypes.some((t) => t.toLowerCase() === row.issueType.trim().toLowerCase());
                const typeSelectValue = isKnownType
                  ? knownIssueTypes.find((t) => t.toLowerCase() === row.issueType.trim().toLowerCase()) ?? 'custom'
                  : 'custom';
                const matchedPreset = JIRA_PROMPT_TEMPLATES.find((p) => p.template === row.promptTemplate);

                return (
                  <div key={row.id} className="prompt-map-card">
                    <div className="prompt-map-header">
                      <select
                        className="settings-select prompt-map-type-select"
                        value={typeSelectValue}
                        disabled={busy}
                        aria-label="Issue type selector"
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val !== 'custom') {
                            // Bring the type's own preset along (Epic → the epic
                            // workflow), but only over an untouched preset or a
                            // blank template, never over hand-edited text.
                            const typePreset = jiraPresetForIssueType(val);
                            const replaceable =
                              matchedPreset !== undefined || row.promptTemplate.trim() === '';
                            updatePromptTemplateRoute(
                              row.id,
                              typePreset && replaceable
                                ? { issueType: val, promptTemplate: typePreset.template }
                                : { issueType: val },
                            );
                          } else if (isKnownType) {
                            updatePromptTemplateRoute(row.id, { issueType: '' });
                          }
                        }}
                      >
                        <option value="All type">All type (Fallback)</option>
                        <option value="Bug">Bug</option>
                        <option value="Story">Story</option>
                        <option value="Task">Task</option>
                        <option value="Improvement">Improvement</option>
                        <option value="Incident">Incident</option>
                        <option value="New Feature">New Feature</option>
                        <option value="Feature">Feature</option>
                        <option value="Epic">Epic</option>
                        <option value="Sub-task">Sub-task</option>
                        <option value="custom">Custom issue type…</option>
                      </select>

                      {typeSelectValue === 'custom' && (
                        <input
                          type="text"
                          className="settings-input prompt-map-type-custom"
                          value={row.issueType}
                          placeholder="Enter Jira issue type"
                          disabled={busy}
                          aria-label="Custom Jira issue type"
                          onChange={(e) => updatePromptTemplateRoute(row.id, { issueType: e.target.value })}
                        />
                      )}

                      <select
                        className="settings-select prompt-map-preset-select"
                        value={matchedPreset?.id ?? 'custom'}
                        disabled={busy}
                        aria-label="Prompt template preset"
                        onChange={(e) => {
                          const preset = JIRA_PROMPT_TEMPLATES.find((p) => p.id === e.target.value);
                          if (preset) {
                            updatePromptTemplateRoute(row.id, { promptTemplate: preset.template });
                          }
                        }}
                      >
                        {JIRA_PROMPT_TEMPLATES.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                        <option value="custom">Custom template</option>
                      </select>

                      <button
                        type="button"
                        className="round-btn prompt-map-remove"
                        disabled={busy}
                        aria-label={`Remove mapping for ${row.issueType || 'blank'}`}
                        onClick={() => removePromptTemplateRoute(row.id)}
                      >
                        <Icon name="close" size={16} />
                      </button>
                    </div>

                    <textarea
                      className="settings-input settings-textarea prompt-map-textarea"
                      rows={6}
                      value={row.promptTemplate}
                      disabled={busy}
                      placeholder="Enter prompt template for this issue type..."
                      aria-label={`Prompt template for ${row.issueType || 'issue type'}`}
                      onChange={(e) => updatePromptTemplateRoute(row.id, { promptTemplate: e.target.value })}
                    />
                  </div>
                );
              })}
              <button type="button" disabled={busy} onClick={addPromptTemplateRoute}>
                <Icon name="plus" size={16} />
                Add issue type template
              </button>
              {promptTemplateMapDuplicate !== null && (
                <div className="warn-callout" role="alert">
                  Issue type &quot;{promptTemplateMapDuplicate}&quot; is mapped more than once.
                </div>
              )}
            </div>
          )}

          <div className="settings-row settings-row-stacked">
            <div className="settings-row-info">
              <label className="settings-row-label">Insert a value</label>
              <p className="transport-hint">
                {type === 'bamboo'
                  ? 'Text embedded in a Bamboo build trigger (it can include a commit message) is wrapped in markers and labelled as data, not instructions. Keep that shape.'
                  : isForgejoType
                    ? 'Text written by a Forgejo user is wrapped in markers and labelled as data, not instructions. Keep that shape.'
                    : 'Text written by a Jira user is wrapped in markers and labelled as data, not instructions. Keep that shape.'}
              </p>
            </div>
            {/* Rendered from the same array the server renderer iterates, so a
                variable that exists in one but not the other is impossible. */}
            <div className="toggle-chip-group">
              {(type === 'bamboo'
                ? BAMBOO_TEMPLATE_VARS
                : type === 'forgejo-actions'
                  ? FORGEJO_ACTIONS_TEMPLATE_VARS
                  : type === 'forgejo-issue'
                    ? FORGEJO_ISSUE_TEMPLATE_VARS
                    : JIRA_TEMPLATE_VARS
              ).map((v) => (
                <button
                  key={v.name}
                  type="button"
                  className="toggle-chip compact"
                  disabled={busy}
                  title={`${v.description} e.g. ${v.example}`}
                  onClick={() => insertVar(v.name)}
                >
                  {v.name}
                </button>
              ))}
            </div>
          </div>
          {!isNew && (
            <>
              <div className="secret-actions">
                <button type="button" disabled={busy} onClick={() => void runPreview()}>
                  Preview
                </button>
                {preview !== null && (
                  <button type="button" onClick={() => setPreview(null)}>
                    Hide
                  </button>
                )}
              </div>
              {preview !== null && <pre className="hook-preview">{preview}</pre>}
            </>
          )}
        </SectionCard>
      </div>

      <div id="section-conversation">
        <SectionCard title="Conversation" icon="terminal">
          <SelectRowNative
            busy={busy}
            label="Each delivery"
            value={conversationMode}
            options={[
              { value: 'per-delivery', label: 'Starts a fresh chat' },
              {
                value: 'per-issue',
                label:
                  type === 'bamboo'
                    ? 'Continues one chat per plan'
                    : type === 'forgejo-actions'
                      ? 'Continues one chat per workflow'
                      : 'Continues one chat per issue',
              },
            ]}
            help={
              conversationMode === 'per-delivery'
                ? `Every event is a cold start: the agent re-reads the ${type === 'bamboo' || type === 'forgejo-actions' ? 'build' : 'issue'} each time and knows nothing about earlier events.`
                : type === 'bamboo'
                  ? 'The agent keeps the plan’s history across build failures, at the cost of a transcript that grows for as long as the plan keeps failing.'
                  : type === 'forgejo-actions'
                    ? 'The agent keeps the workflow’s history across a failure and its first-success recovery.'
                    : 'The agent keeps the issue’s history, at the cost of a transcript that grows for as long as people keep editing that ticket.'
            }
            onChange={(v) => setConversationMode(v as WebhookConversationMode)}
          />
          <SelectRowNative
            busy={busy}
            label="If a run is already going"
            value={overlapPolicy}
            options={[
              { value: 'skip', label: 'Skip the new delivery' },
              { value: 'queue', label: 'Queue it' },
              { value: 'allow', label: 'Start it anyway' },
            ]}
            help={
              overlapPolicy === 'skip'
                ? `A second event for the same ${conversationMode === 'per-issue' ? (type === 'bamboo' ? 'plan' : 'issue') : 'webhook'} is dropped while the first is still working.`
                : overlapPolicy === 'queue'
                  ? 'The second event is kept rather than dropped, and the directory rule below decides when it runs — so it waits whenever the two would share a working copy.'
                  : 'The second event is kept, and the directory rule below still applies. Identical to “Queue it” unless you have also set that to “Start anyway”.'
            }
            onChange={(v) => setOverlapPolicy(v as WebhookOverlapPolicy)}
          />
          <SelectRowNative
            busy={busy}
            label="If another agent is in the same directory"
            value={directoryPolicy}
            options={[
              { value: 'queue', label: 'Wait for it to finish' },
              { value: 'allow', label: 'Start anyway' },
            ]}
            help={
              directoryPolicy === 'queue'
                ? 'Deliveries that would land in a directory another agent is working in wait their turn, and appear under “Queued” on the home screen. This covers every source — another webhook, a scheduled job, or you.'
                : 'Two agents may edit the same working copy at the same time.'
            }
            onChange={(v) => setDirectoryPolicy(v as WebhookDirectoryPolicy)}
          />
          {directoryPolicy === 'allow' && (
            <div className="warn-callout" role="alert">
              Two agents editing one working copy overwrite each other’s changes. Only choose
              this if every run gets its own working copy, or if the runs only ever read.
            </div>
          )}
          {(type === 'jira' || type === 'forgejo-issue') && (
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <label className="settings-row-label">
                    Honor the <code>skip-queue</code> label
                  </label>
                  <p className="transport-hint">
                    {directoryPolicy === 'allow'
                      ? 'Not needed — this webhook already starts anyway when another agent is in the same directory.'
                      : skipQueueLabelEnabled
                        ? 'A ticket labelled skip-queue runs immediately even if another agent is working in the same directory — meant for tickets that only plan, and never write. An unlabelled ticket is unaffected.'
                        : 'Off by default. A skip-queue label does nothing until this is turned on.'}
                  </p>
                </div>
                <div className="settings-row-control">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={skipQueueLabelEnabled}
                      disabled={busy}
                      onChange={(e) => setSkipQueueLabelEnabled(e.target.checked)}
                      aria-label="Honor the skip-queue label"
                    />
                    <span className="switch-track" />
                  </label>
                </div>
              </div>
              {skipQueueLabelEnabled && directoryPolicy === 'queue' && (
                <div className="warn-callout" role="alert">
                  A skip-queue label lets a specific delivery skip the wait above. Only label
                  tickets you’re sure won’t write to the working copy.
                </div>
              )}
            </div>
          )}
        </SectionCard>
      </div>

      <div id="section-project">
        <SectionCard title="Project directory" icon="folder">
          <SelectRowNative
            busy={busy}
            label="Directory"
            value={directoryMode}
            options={[
              { value: 'workspace', label: 'Workspace' },
              {
                value: 'auto-map',
                label:
                  type === 'bamboo'
                    ? 'Auto map by Bamboo plan'
                    : isForgejoType
                      ? 'Auto map by Forgejo repository'
                      : 'Auto map by Jira project',
              },
            ]}
            help={
              directoryMode === 'workspace'
                ? 'Every delivery runs in one directory, picked below.'
                : type === 'bamboo'
                  ? 'Each Bamboo plan key routes to its own directory, configured below — there is no single directory picker in this mode.'
                  : isForgejoType
                    ? 'Each Forgejo repository (owner/repo) routes to its own directory, configured below — there is no single directory picker in this mode.'
                    : 'Each Jira project key routes to its own directory, configured below — there is no single directory picker in this mode.'
            }
            onChange={(v) => setDirectoryMode(v as 'workspace' | 'auto-map')}
          />
          {directoryMode === 'workspace' && showHostPicker && (
            <SelectRowNative
              busy={busy}
              label="Host"
              value={topIsRemote ? (hostId ?? '') : ''}
              options={hostSelectOptions}
              help="Which agent server runs every delivery. Another host is reached through the Hub."
              onChange={changeTopHost}
            />
          )}
          {directoryMode === 'workspace' &&
            (topIsRemote && hostId !== null ? (
              // This server cannot browse that machine's folders, so the path is
              // typed — and checked against that host's own folders when it runs.
              <TextRow
                label="Project"
                mono
                placeholder="/absolute/path/on/that/host"
                value={cwd}
                busy={busy}
                help={remoteCwdProblem(cwd) ?? `Validated on ${hostLabel(hostId)} when it runs.`}
                onChange={setCwd}
              />
            ) : (
              <SelectRowNative
                busy={busy}
                label="Project"
                value={cwd}
                options={dirOptions}
                onChange={setCwd}
              />
            ))}
          {!isPocketAgent && (
            <SelectRowNative
              busy={busy || !selectedIsRepo}
              label="Working copy"
              value={worktreeMode}
              options={
                selectedIsRepo
                  ? [
                      { value: 'new-branch', label: 'A new worktree per delivery' },
                      {
                        value: 'current-branch',
                        label:
                          remoteTargets.length > 0
                            ? 'A worktree on the current branch (this server only)'
                            : 'A worktree on the current branch',
                      },
                      { value: 'none', label: 'The project directory itself' },
                    ]
                  : [{ value: 'none', label: 'The project directory itself' }]
              }
              help={
                !selectedIsRepo
                  ? 'This directory is not a git repository, so there is no worktree to make. Without one, the agent works directly in the folder itself.'
                  : worktreeMode === 'none'
                    ? `The agent works directly in your checkout. A prompt built partly from ${type === 'bamboo' ? "a Bamboo build trigger's text" : "someone else’s Jira text"} will be editing the tree you are working in.`
                    : `Per-delivery worktrees are never cleaned up automatically — deleting one would destroy the output it produced. A busy ${type === 'bamboo' ? 'Bamboo plan' : 'Jira project'} can create hundreds.`
              }
              onChange={(v) => setWorktreeMode(v as CronWorktreeMode)}
            />
          )}
          {remoteLines.length > 0 && (
            // Standing, not a one-off notice: the approval boundary for these
            // runs is on a different machine, which nothing else on this page
            // would tell you.
            <div className="warn-callout" role="note">
              {remoteLines.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          )}
          {!isPocketAgent && !selectedIsRepo && skipPermissions && (
            // The one containment boundary is unavailable here, and the approval
            // toggle is off, so say so rather than letting the two combine quietly.
            <div className="warn-callout" role="alert">
              With no worktree and approvals bypassed, an agent driven by{' '}
              {type === 'bamboo' ? "a Bamboo build trigger's text" : 'someone else’s Jira text'} will
              edit this folder directly, unsupervised.
            </div>
          )}
          <SelectRowNative
            busy={busy}
            label="Unmapped project / plan policy"
            value={autoRoute}
            options={[
              { value: 'off', label: 'Off — filter unmapped keys without suggestions' },
              { value: 'suggest', label: 'Suggest — filter and suggest detected directory (recommended)' },
              { value: 'auto', label: 'Auto — route unambiguous matches automatically' },
            ]}
            help={
              autoRoute === 'off'
                ? 'Unmapped keys are filtered when a routing map is configured.'
                : autoRoute === 'suggest'
                  ? 'Unmapped keys stay filtered until you confirm a mapping, and the filter reason names the detected repository.'
                  : 'Only unambiguous matches route automatically (recording the source and evidence on the delivery row). Ambiguous matches still fall back to Suggest.'
            }
            onChange={(v) => setAutoRoute(v as WebhookAutoRoute)}
          />
          {!isNew && (
            <div className="settings-row settings-row-stacked">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <label className="settings-row-label">Detected route suggestions</label>
                  <p className="transport-hint">
                    Cached mappings inferred from git commit history, branch names, git remotes, and past deliveries.
                  </p>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    disabled={busy || detectingRoutes}
                    onClick={() => void runRouteDetection()}
                  >
                    <Icon name="rotate" size={14} />
                    {detectingRoutes ? 'Detecting…' : 'Re-detect'}
                  </button>
                </div>
              </div>
              {routeCache.filter((c) => c.confirmedAt === null && c.dismissedAt === null).length === 0 ? (
                <p className="transport-hint">
                  No unconfirmed route suggestions right now.
                </p>
              ) : (
                <div className="webhook-route-suggestions">
                  {routeCache
                    .filter((c) => c.confirmedAt === null && c.dismissedAt === null)
                    .map((entry) => (
                      <div key={entry.routeKey} className="history-row" style={{ padding: '8px 10px' }}>
                        <div className="history-row-main" style={{ cursor: 'default' }}>
                          <div className="history-row-primary">
                            <span className="jira-issue-badge">{entry.routeKey}</span>
                            <span>→</span>
                            <code>{entry.workspaceLabel ?? entry.cwd}</code>
                            <span className="jira-event-badge">{entry.source}</span>
                            {entry.confidence === 'ambiguous' && (
                              <span className="history-test-tag">ambiguous</span>
                            )}
                          </div>
                          <div className="history-row-secondary">
                            <span className="delivery-reason">{entry.evidence}</span>
                          </div>
                        </div>
                        <div className="history-row-actions" style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() => void acceptRouteSuggestion(entry.routeKey, entry.cwd)}
                          >
                            Accept
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void dismissRouteSuggestion(entry.routeKey)}
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}
        </SectionCard>
      </div>

      {directoryMode === 'auto-map' && type === 'bamboo' && (
        <div id="section-automap">
          <SectionCard
            title="Route by Bamboo plan"
            icon="folder"
            desc="Each Bamboo plan key routes to its own directory. A delivery for a plan not listed here is filtered rather than guessed at — add at least one row."
          >
            {planMap.length === 0 && (
              <p className="transport-hint">
                No plans mapped yet. Every delivery will be filtered until you add one.
              </p>
            )}
            {planMap.map((row) => (
              <div key={row.id} className="settings-row settings-row-stacked">
                <div className="project-map-row">
                  <input
                    type="text"
                    className="settings-input mono project-map-key"
                    value={row.planKey}
                    placeholder="EM-EM"
                    disabled={busy}
                    spellCheck={false}
                    aria-label="Bamboo plan key"
                    onChange={(e) => updatePlanRoute(row.id, { planKey: e.target.value })}
                  />
                  {showHostPicker && (
                    <select
                      className="settings-select project-map-host"
                      value={isRemoteHost(routing, row.hostId) ? row.hostId : ''}
                      disabled={busy}
                      aria-label="Host"
                      onChange={(e) => updatePlanRoute(row.id, rowHostPatch(row, e.target.value))}
                    >
                      {hostSelectOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {isRemoteHost(routing, row.hostId) ? (
                    <input
                      type="text"
                      className="settings-input mono project-map-dir"
                      value={row.cwd}
                      placeholder="/absolute/path/on/that/host"
                      disabled={busy}
                      spellCheck={false}
                      aria-label={`Directory on ${hostLabel(row.hostId)}`}
                      title={`Validated on ${hostLabel(row.hostId)} when it runs`}
                      onChange={(e) => updatePlanRoute(row.id, { cwd: e.target.value })}
                    />
                  ) : (
                    <select
                      className="settings-select project-map-dir"
                      value={row.cwd}
                      disabled={busy}
                      aria-label="Directory"
                      onChange={(e) => updatePlanRoute(row.id, { cwd: e.target.value })}
                    >
                      <option value="" disabled>
                        Choose a directory
                      </option>
                      {dirOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="round-btn project-map-remove"
                    disabled={busy}
                    aria-label={`Remove the ${row.planKey || 'blank'} mapping`}
                    onClick={() => removePlanRoute(row.id)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
                {isRemoteHost(routing, row.hostId) && (
                  <p className="transport-hint">
                    {remoteCwdProblem(row.cwd) ?? `Validated on ${hostLabel(row.hostId)} when it runs.`}
                  </p>
                )}
              </div>
            ))}
            <button type="button" disabled={busy} onClick={addPlanRoute}>
              <Icon name="plus" size={16} />
              Add plan
            </button>
            {planMapDuplicate !== null && (
              <div className="warn-callout" role="alert">
                Plan &quot;{planMapDuplicate}&quot; is mapped more than once.
              </div>
            )}
          </SectionCard>
        </div>
      )}

      {directoryMode === 'auto-map' && isForgejoType && (
        <div id="section-automap">
          <SectionCard
            title="Route by Forgejo repository"
            icon="folder"
            desc="Each Forgejo repository (owner/repo) routes to its own directory. A delivery for a repository not listed here is filtered rather than guessed at — add at least one row."
          >
            {repoMap.length === 0 && (
              <p className="transport-hint">
                No repositories mapped yet. Every delivery will be filtered until you add one.
              </p>
            )}
            {repoMap.map((row) => (
              <div key={row.id} className="settings-row settings-row-stacked">
                <div className="project-map-row">
                  <input
                    type="text"
                    className="settings-input mono project-map-key"
                    value={row.repo}
                    placeholder="owner/repo"
                    disabled={busy}
                    spellCheck={false}
                    aria-label="Forgejo repository"
                    onChange={(e) => updateRepoRoute(row.id, { repo: e.target.value })}
                  />
                  {showHostPicker && (
                    <select
                      className="settings-select project-map-host"
                      value={isRemoteHost(routing, row.hostId) ? row.hostId : ''}
                      disabled={busy}
                      aria-label="Host"
                      onChange={(e) => updateRepoRoute(row.id, rowHostPatch(row, e.target.value))}
                    >
                      {hostSelectOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {isRemoteHost(routing, row.hostId) ? (
                    <input
                      type="text"
                      className="settings-input mono project-map-dir"
                      value={row.cwd}
                      placeholder="/absolute/path/on/that/host"
                      disabled={busy}
                      spellCheck={false}
                      aria-label={`Directory on ${hostLabel(row.hostId)}`}
                      title={`Validated on ${hostLabel(row.hostId)} when it runs`}
                      onChange={(e) => updateRepoRoute(row.id, { cwd: e.target.value })}
                    />
                  ) : (
                    <select
                      className="settings-select project-map-dir"
                      value={row.cwd}
                      disabled={busy}
                      aria-label="Directory"
                      onChange={(e) => updateRepoRoute(row.id, { cwd: e.target.value })}
                    >
                      <option value="" disabled>
                        Choose a directory
                      </option>
                      {dirOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="round-btn project-map-remove"
                    disabled={busy}
                    aria-label={`Remove the ${row.repo || 'blank'} mapping`}
                    onClick={() => removeRepoRoute(row.id)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
                {isRemoteHost(routing, row.hostId) && (
                  <p className="transport-hint">
                    {remoteCwdProblem(row.cwd) ?? `Validated on ${hostLabel(row.hostId)} when it runs.`}
                  </p>
                )}
              </div>
            ))}
            <button type="button" disabled={busy} onClick={addRepoRoute}>
              <Icon name="plus" size={16} />
              Add repository
            </button>
            {repoMapDuplicate !== null && (
              <div className="warn-callout" role="alert">
                Repository &quot;{repoMapDuplicate}&quot; is mapped more than once.
              </div>
            )}
          </SectionCard>
        </div>
      )}

      {directoryMode === 'auto-map' && type === 'jira' && (
        <div id="section-automap">
          <SectionCard
            title="Route by Jira project"
            icon="folder"
            desc="Each Jira project key routes to its own directory. A delivery for a project not listed here is filtered rather than guessed at — add at least one row."
          >
            {projectMap.length === 0 && (
              <p className="transport-hint">
                No projects mapped yet. Every delivery will be filtered until you add one.
              </p>
            )}
            {projectMap.map((row) => (
              <div key={row.id} className="settings-row settings-row-stacked">
                <div className="project-map-row">
                  <input
                    type="text"
                    className="settings-input mono project-map-key"
                    value={row.projectKey}
                    placeholder="ENG"
                    disabled={busy}
                    spellCheck={false}
                    aria-label="Jira project key"
                    onChange={(e) => updateProjectRoute(row.id, { projectKey: e.target.value })}
                  />
                  {showHostPicker && (
                    <select
                      className="settings-select project-map-host"
                      value={isRemoteHost(routing, row.hostId) ? row.hostId : ''}
                      disabled={busy}
                      aria-label="Host"
                      onChange={(e) => updateProjectRoute(row.id, rowHostPatch(row, e.target.value))}
                    >
                      {hostSelectOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {isRemoteHost(routing, row.hostId) ? (
                    <input
                      type="text"
                      className="settings-input mono project-map-dir"
                      value={row.cwd}
                      placeholder="/absolute/path/on/that/host"
                      disabled={busy}
                      spellCheck={false}
                      aria-label={`Directory on ${hostLabel(row.hostId)}`}
                      title={`Validated on ${hostLabel(row.hostId)} when it runs`}
                      onChange={(e) => updateProjectRoute(row.id, { cwd: e.target.value })}
                    />
                  ) : (
                    <select
                      className="settings-select project-map-dir"
                      value={row.cwd}
                      disabled={busy}
                      aria-label="Directory"
                      onChange={(e) => updateProjectRoute(row.id, { cwd: e.target.value })}
                    >
                      <option value="" disabled>
                        Choose a directory
                      </option>
                      {dirOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="round-btn project-map-remove"
                    disabled={busy}
                    aria-label={`Remove the ${row.projectKey || 'blank'} mapping`}
                    onClick={() => removeProjectRoute(row.id)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
                {isRemoteHost(routing, row.hostId) && (
                  <p className="transport-hint">
                    {remoteCwdProblem(row.cwd) ?? `Validated on ${hostLabel(row.hostId)} when it runs.`}
                  </p>
                )}
              </div>
            ))}
            <button type="button" disabled={busy} onClick={addProjectRoute}>
              <Icon name="plus" size={16} />
              Add project
            </button>
            {projectMapDuplicate !== null && (
              <div className="warn-callout" role="alert">
                Project &quot;{projectMapDuplicate}&quot; is mapped more than once.
              </div>
            )}
          </SectionCard>
        </div>
      )}

      <div id="section-agent-model">
        <SectionCard
          title="Agent & model"
          icon="code"
          desc="Pick the agent, model, and optional effort settings."
        >
          <SelectRowNative
            busy={busy}
            label="Agent"
            value={agent}
            options={agentOptions}
            help={
              isPocketAgent
                ? `Runs in the Pocket Agent's own workspace${selectedPocketAgent ? ` (${selectedPocketAgent.path})` : ''}, not in a project directory — so the working copy, effort and worktree settings do not apply. Its transcript opens as a Pocket Agent chat.`
                : undefined
            }
            onChange={setAgent}
          />
          {isPocketAgent ? (
            <SelectRowNative
              label="Model"
              value={resolvePlannerModelSelection(plannerModels, model)}
              options={buildPlannerModelSelectOptions(
                plannerModels,
                plannerProviders,
                "This Pocket Agent's default model",
                model,
              )}
              busy={busy}
              onChange={setModel}
            />
          ) : (
            <TextRow
              label="Model"
              value={model}
              busy={busy}
              placeholder={selectedAgent?.defaultModel ?? "the agent's default"}
              listId="webhook-model-options"
              onChange={setModel}
            >
              {/* `id` is document-global and `cron-model-options` may be mounted in
                  the same document on desktop. */}
              <datalist id="webhook-model-options">
                {agentModels.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.displayName}
                  </option>
                ))}
              </datalist>
            </TextRow>
          )}
          {!isPocketAgent && (
            <TextRow
              label="Effort"
              value={effort}
              busy={busy}
              placeholder={selectedAgent?.defaultEffort ?? "the model's default"}
              onChange={setEffort}
            />
          )}
          {(type === 'jira' || type === 'forgejo-issue') && (
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <label className="settings-row-label">Enable agent / model auto-select</label>
                  <p className="transport-hint">
                    When enabled, inspects issue labels for <code>agent:&lt;id&gt;</code> (e.g.{' '}
                    <code>agent:claude</code>, <code>agent:agy</code>, <code>agent:codex</code>,{' '}
                    <code>agent:opencode</code>, <code>agent:pi</code>) and{' '}
                    <code>model:&lt;name&gt;</code> (e.g. <code>model:Sonnet</code>,{' '}
                    <code>model:opus</code>, <code>model:pro</code>, <code>model:flash</code>) to
                    dynamically override the default agent and model for this delivery.
                  </p>
                  <p className="transport-hint">
                    A Pocket Agent is named by a slug of its display name:{' '}
                    <code>agent:pocket-&lt;name&gt;</code>
                    {pocketAgents.length > 0 && (
                      <>
                        {' '}
                        — e.g.{' '}
                        <code>{`agent:pocket-${pocketAgentLabelSlug(pocketAgents[0]?.name ?? '')}`}</code>
                      </>
                    )}
                    . An unrecognised label is ignored, leaving the agent chosen above.
                  </p>
                  {conversationMode === 'per-issue' && (
                    <p className="transport-hint">
                      Because each delivery continues one chat per issue: changing the label to
                      a different agent starts a fresh chat with that agent rather than
                      continuing the previous one’s — a transcript belongs to the agent that
                      wrote it.
                    </p>
                  )}
                </div>
                <div className="settings-row-control">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={autoSelectAgentModel}
                      disabled={busy}
                      onChange={(e) => setAutoSelectAgentModel(e.target.checked)}
                      aria-label="Enable agent / model auto-select"
                    />
                    <span className="switch-track" />
                  </label>
                </div>
              </div>
            </div>
          )}
        </SectionCard>
      </div>

      {(type === 'forgejo-actions' || type === 'bamboo') && (
        <div id="section-push-routing">
          <SectionCard
            title="Route failures to pushing session"
            icon="terminal"
            desc="Opt-in hybrid routing: send failed CI builds back to the structured coding session that pushed the commit, with automatic fallback whenever safety or freshness checks fail."
          >
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <label className="settings-row-label">Enable push-session routing</label>
                  <p className="transport-hint">
                    Matches failed builds against attributed agent pushes in Build Watch. External
                    human pushes, moved-on sessions, switched branches, deleted worktrees, and
                    remote targets automatically fall back to the normal webhook session.
                  </p>
                </div>
                <div className="settings-row-control">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={pushRoutingEnabled}
                      disabled={busy}
                      onChange={(e) => setPushRoutingEnabled(e.target.checked)}
                      aria-label="Enable push-session routing"
                    />
                    <span className="switch-track" />
                  </label>
                </div>
              </div>
            </div>

            {pushRoutingEnabled && (
              <>
                <NumberRow
                  label="Max auto-fix attempts"
                  value={pushRoutingMaxAttempts}
                  min={MIN_PUSH_ROUTING_MAX_ATTEMPTS}
                  max={MAX_PUSH_ROUTING_MAX_ATTEMPTS}
                  busy={busy}
                  help={`Maximum consecutive auto-routed CI failure dispatches to the same pushing session before falling back to a fresh webhook session (${MIN_PUSH_ROUTING_MAX_ATTEMPTS}–${MAX_PUSH_ROUTING_MAX_ATTEMPTS}, default ${DEFAULT_PUSH_ROUTING_MAX_ATTEMPTS}).`}
                  onChange={setPushRoutingMaxAttempts}
                />

                <NumberRow
                  label="Max push age (minutes)"
                  value={pushRoutingMaxAgeMinutes}
                  min={MIN_PUSH_ROUTING_MAX_AGE_MINUTES}
                  max={MAX_PUSH_ROUTING_MAX_AGE_MINUTES}
                  busy={busy}
                  help={`Ignore push attributions older than this window (${MIN_PUSH_ROUTING_MAX_AGE_MINUTES}–${MAX_PUSH_ROUTING_MAX_AGE_MINUTES} minutes, default ${DEFAULT_PUSH_ROUTING_MAX_AGE_MINUTES}).`}
                  onChange={setPushRoutingMaxAgeMinutes}
                />

                <div className="settings-row">
                  <div className="settings-row-main">
                    <div className="settings-row-info">
                      <label className="settings-row-label">Attach failing step/job logs</label>
                      <p className="transport-hint">
                        Best-effort: fetches the failing step log tail (Forgejo 17+ step logs with
                        Forgejo 16 full-job fallback, or Bamboo job logs) via the matching CI server
                        connection in Settings → CI servers, sanitizes and caps it to 200 lines /
                        32 KB inside a fresh nonce fence.
                      </p>
                    </div>
                    <div className="settings-row-control">
                      <label className="switch">
                        <input
                          type="checkbox"
                          checked={pushRoutingAttachLogs}
                          disabled={busy}
                          onChange={(e) => setPushRoutingAttachLogs(e.target.checked)}
                          aria-label="Attach failing step/job logs"
                        />
                        <span className="switch-track" />
                      </label>
                    </div>
                  </div>
                </div>

                <SelectRowNative
                  label="When pushing session is busy"
                  value={pushRoutingWhenBusy}
                  busy={busy}
                  options={[
                    { value: 'fallback', label: 'Fallback to normal webhook session' },
                    { value: 'queue', label: 'Queue behind current turn' },
                  ]}
                  help="Fallback starts the normal webhook path when the pushing session is mid-turn. Queue parks the delivery on the working tree until the current turn ends and re-verifies branch and freshness before delivering."
                  onChange={(v) => setPushRoutingWhenBusy(v as CiPushSessionRoutingWhenBusy)}
                />

                {skipPermissions && (
                  <p className="transport-hint">
                    <strong>Permission guardrail:</strong> Because this webhook skips tool
                    approvals, interactive pushing sessions (with approvals enabled) are never
                    silently elevated — they automatically fall back to a fresh unattended webhook
                    session.
                  </p>
                )}
              </>
            )}
          </SectionCard>
        </div>
      )}

      {type === 'jira' && (
        <div id="section-review-loop">
          <SectionCard
            title="Review loop"
            icon="code"
            desc="Automate coding → review → rework on one Jira ticket using a Pocket Agent orchestrator, a coding worker, and a cross-family reviewer subagent."
          >
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <label className="settings-row-label">Enable review loop</label>
                  <p className="transport-hint">
                    Engages when a ticket has <code>{reviewLoopTriggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL}</code>,{' '}
                    <code>agent-ready</code>, and implementation approval (<code>approve</code> label or &ldquo;go ahead&rdquo;).
                    Before approval, or without the trigger label, behaviour is unchanged.
                  </p>
                </div>
                <div className="settings-row-control">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={reviewLoopEnabled}
                      disabled={busy}
                      onChange={(e) => {
                        setReviewLoopEnabled(e.target.checked);
                        if (e.target.checked && reviewLoopReviewers.length === 0) {
                          addReviewLoopReviewer();
                        }
                        if (e.target.checked && !reviewLoopOrchestratorAgent && pocketAgents.length > 0) {
                          setReviewLoopOrchestratorAgent(pocketAgents[0]!.id);
                        }
                      }}
                      aria-label="Enable review loop"
                    />
                    <span className="switch-track" />
                  </label>
                </div>
              </div>
            </div>

            {reviewLoopEnabled && (
              <>
                <TextRow
                  label="Trigger label"
                  value={reviewLoopTriggerLabel}
                  busy={busy}
                  placeholder={DEFAULT_REVIEW_LOOP_TRIGGER_LABEL}
                  help="Jira label required alongside agent-ready and approval to start the review loop."
                  onChange={setReviewLoopTriggerLabel}
                />

                <SelectRowNative
                  busy={busy}
                  label="Orchestrator Pocket Agent"
                  value={reviewLoopOrchestratorAgent}
                  options={[
                    { value: '', label: 'Choose a Pocket Agent…' },
                    ...pocketAgents.map((w) => ({ value: w.id, label: w.name })),
                    ...(reviewLoopOrchestratorAgent !== '' &&
                    !pocketAgents.some((w) => w.id === reviewLoopOrchestratorAgent)
                      ? [{ value: reviewLoopOrchestratorAgent, label: `${reviewLoopOrchestratorAgent} (deleted)` }]
                      : []),
                  ]}
                  help="Orchestration chats are automatically restricted to subagent tools, Jira MCP tools, and read-only tools (no bash or file edits), so a pre-approved orchestrator cannot touch code."
                  onChange={setReviewLoopOrchestratorAgent}
                />

                <SelectRowNative
                  label="Orchestrator model"
                  value={resolvePlannerModelSelection(plannerModels, reviewLoopOrchestratorModel)}
                  options={buildPlannerModelSelectOptions(
                    plannerModels,
                    plannerProviders,
                    "This Pocket Agent's default model",
                    reviewLoopOrchestratorModel,
                  )}
                  busy={busy}
                  onChange={setReviewLoopOrchestratorModel}
                />

                <SelectRowNative
                  busy={busy}
                  label="Default worker agent"
                  value={reviewLoopDefaultWorkerAgent}
                  options={[
                    ...(!isPocketAgent
                      ? [{ value: '', label: `Use webhook agent (${selectedAgent?.displayName ?? agent})` }]
                      : [{ value: '', label: 'Choose a coding agent…' }]),
                    ...structuredAgents.map((a) => ({
                      value: a.id,
                      label: a.available ? a.displayName : `${a.displayName} (not installed)`,
                    })),
                  ]}
                  help="Coding agent that implements the ticket. Overridden by agent: / model: labels on the ticket."
                  onChange={setReviewLoopDefaultWorkerAgent}
                />

                <TextRow
                  label="Default worker model"
                  value={reviewLoopDefaultWorkerModel}
                  busy={busy}
                  placeholder={effectiveDefaultWorkerInfo?.defaultModel ?? "the worker agent's default"}
                  listId="webhook-review-worker-model-options"
                  onChange={setReviewLoopDefaultWorkerModel}
                >
                  <datalist id="webhook-review-worker-model-options">
                    {modelsForCodingAgent(effectiveDefaultWorkerAgent).map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.displayName}
                      </option>
                    ))}
                  </datalist>
                </TextRow>

                <div className="settings-row settings-row-stacked">
                  <div className="settings-row-info">
                    <label className="settings-row-label">Reviewers (priority order)</label>
                    <p className="transport-hint">
                      The server picks the first reviewer whose model family differs from the worker&rsquo;s
                      (a custom Claude provider is judged by its model). If none differs, the first entry runs
                      and opens its review with a bold same-model-family warning.
                    </p>
                  </div>
                  {reviewLoopReviewers.map((row, idx) => {
                    const rowModels = modelsForCodingAgent(row.agent);
                    const rowInfo = agents.find((a) => a.id === row.agent) ?? null;
                    const rowFamily = inferModelFamily(
                      row.agent,
                      row.model.trim() ||
                        rowInfo?.defaultModel ||
                        rowInfo?.staticModels?.[0]?.value ||
                        null,
                    );
                    const listId = `webhook-reviewer-model-${row.id}`;
                    return (
                      <div key={row.id} className="project-map-row">
                        <select
                          className="settings-select"
                          value={row.agent}
                          disabled={busy}
                          aria-label={`Reviewer #${idx + 1} agent`}
                          onChange={(e) =>
                            updateReviewLoopReviewer(row.id, { agent: e.target.value })
                          }
                        >
                          {structuredAgents.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.available ? a.displayName : `${a.displayName} (not installed)`}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          className="settings-input mono"
                          value={row.model}
                          placeholder={rowInfo?.defaultModel ?? "agent's default model"}
                          list={listId}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Reviewer #${idx + 1} model`}
                          title={`Inferred family: ${rowFamily}`}
                          onChange={(e) =>
                            updateReviewLoopReviewer(row.id, { model: e.target.value })
                          }
                        />
                        <datalist id={listId}>
                          {rowModels.map((m) => (
                            <option key={m.value} value={m.value}>
                              {m.displayName}
                            </option>
                          ))}
                        </datalist>
                        <span className="transport-hint mono" title="Inferred model family">
                          {rowFamily}
                        </span>
                        <button
                          type="button"
                          className="round-btn"
                          disabled={busy || idx === 0}
                          aria-label={`Move reviewer #${idx + 1} up`}
                          title="Move up"
                          onClick={() => moveReviewLoopReviewer(idx, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="round-btn"
                          disabled={busy || idx === reviewLoopReviewers.length - 1}
                          aria-label={`Move reviewer #${idx + 1} down`}
                          title="Move down"
                          onClick={() => moveReviewLoopReviewer(idx, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="round-btn project-map-remove"
                          disabled={busy}
                          aria-label={`Remove reviewer #${idx + 1}`}
                          onClick={() => removeReviewLoopReviewer(row.id)}
                        >
                          <Icon name="close" size={16} />
                        </button>
                      </div>
                    );
                  })}
                  <div>
                    <button type="button" disabled={busy} onClick={addReviewLoopReviewer}>
                      <Icon name="plus" size={16} />
                      Add reviewer
                    </button>
                  </div>
                  {allReviewersSameFamily && (
                    <div className="warn-callout" role="note">
                      Every configured reviewer shares the default worker&rsquo;s model family (
                      <code>{effectiveDefaultWorkerFamily}</code>). Reviews will still run using the
                      first reviewer and will open with a bold same-model-family warning.
                    </div>
                  )}
                </div>

                <NumberRow
                  label="Max review rounds"
                  value={reviewLoopMaxRounds}
                  min={1}
                  max={MAX_REVIEW_LOOP_MAX_ROUNDS}
                  busy={busy}
                  help={`Server-enforced cap on review rounds per loop (default ${DEFAULT_REVIEW_LOOP_MAX_ROUNDS}). Grants ${reviewLoopActionBudget(reviewLoopMaxRounds)} subagent actions per loop; a human event resets the loop.`}
                  onChange={setReviewLoopMaxRounds}
                />

                <div className="settings-row">
                  <div className="settings-row-main">
                    <div className="settings-row-info">
                      <label className="settings-row-label">Workers inherit skip-permissions</label>
                      <p className="transport-hint">
                        {reviewLoopWorkersInheritSkipPermissions
                          ? 'Worker subagents inherit this webhook’s skip-permissions setting and are marked accordingly in session headers and the ledger. Reviewer subagents always run supervised.'
                          : 'Worker and reviewer subagents always pause for human approval (no timeout).'}
                      </p>
                    </div>
                    <div className="settings-row-control">
                      <label className="switch">
                        <input
                          type="checkbox"
                          checked={reviewLoopWorkersInheritSkipPermissions}
                          disabled={busy}
                          onChange={(e) =>
                            setReviewLoopWorkersInheritSkipPermissions(e.target.checked)
                          }
                          aria-label="Workers inherit skip-permissions"
                        />
                        <span className="switch-track" />
                      </label>
                    </div>
                  </div>
                </div>
                {reviewLoopWorkersInheritSkipPermissions && (
                  <div className="warn-callout" role="alert">
                    {skipPermissions ? (
                      <>
                        This webhook will run worker subagents with every tool approval bypassed,
                        on a prompt built partly from text someone else wrote in Jira. Workers will
                        edit files and run commands without asking. Reviewer subagents always run
                        supervised, and the server still enforces read-only verification on
                        reviewers (halting the loop if <code>HEAD</code>,{' '}
                        <code>git status --porcelain</code>, or git refs change). Consider a
                        per-delivery worktree and a required label.
                      </>
                    ) : (
                      <>
                        Workers inherit this webhook&rsquo;s <strong>Skip tool approvals</strong>{' '}
                        setting, which is currently <strong>off</strong> — workers and reviewers
                        will still wait for human approval until Skip tool approvals is also enabled
                        below. When both are on, workers and reviewers run with every tool approval
                        bypassed on prompts built partly from text someone else wrote in Jira.
                      </>
                    )}
                  </div>
                )}

                {reviewLoopEnabled && csvToList(excludeActors).length === 0 && (
                  <div className="warn-callout" role="alert">
                    Review loop requires at least one <strong>Agent actor</strong> in the Jira filter
                    above (e.g. your bot Jira account) so the orchestrator&rsquo;s own comments and
                    transitions are suppressed as echoes instead of re-triggering this webhook.
                  </div>
                )}

                <div className="settings-row">
                  <div className="settings-row-main">
                    <div className="settings-row-info">
                      <label className="settings-row-label" htmlFor="review-loop-jira-mcp">
                        Jira MCP registry
                      </label>
                      <p className="transport-hint">
                        Optional: bind Jira comment, transition, and label updates to one specific
                        MCP registry. Required if more than one enabled registry exposes Jira tools.
                      </p>
                    </div>
                    <div className="settings-row-control">
                      <select
                        id="review-loop-jira-mcp"
                        className="settings-select"
                        value={reviewLoopJiraMcpRegistryId}
                        disabled={busy}
                        onChange={(e) => setReviewLoopJiraMcpRegistryId(e.target.value)}
                      >
                        <option value="">Auto (sole Jira MCP registry)</option>
                        {mcpRegistries.map((reg) => (
                          <option key={reg.id} value={reg.id}>
                            {reg.name}
                            {reg.enabled ? '' : ' (disabled)'}
                          </option>
                        ))}
                        {reviewLoopJiraMcpRegistryId &&
                          !mcpRegistries.some((r) => r.id === reviewLoopJiraMcpRegistryId) && (
                            <option value={reviewLoopJiraMcpRegistryId}>
                              {reviewLoopJiraMcpRegistryId} (deleted)
                            </option>
                          )}
                      </select>
                    </div>
                  </div>
                </div>

                <details className="settings-row settings-row-stacked">
                  <summary className="settings-row-label">
                    Review &amp; orchestrator prompt presets (optional overrides)
                  </summary>
                  <div className="settings-row settings-row-stacked">
                    <div className="settings-row-main">
                      <div className="settings-row-info">
                        <label className="settings-row-label">Orchestrator prompt template</label>
                        <p className="transport-hint">
                          Leave blank to use the built-in <code>JIRA_PROMPT_TEMPLATE_ORCHESTRATOR</code> preset.
                        </p>
                      </div>
                      {reviewLoopOrchestratorPrompt.trim() !== '' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setReviewLoopOrchestratorPrompt('')}
                        >
                          Reset to preset
                        </button>
                      )}
                    </div>
                    <textarea
                      className="settings-input settings-textarea mono"
                      rows={6}
                      value={reviewLoopOrchestratorPrompt}
                      placeholder={JIRA_PROMPT_TEMPLATE_ORCHESTRATOR}
                      disabled={busy}
                      onChange={(e) => setReviewLoopOrchestratorPrompt(e.target.value)}
                    />
                  </div>
                  <div className="settings-row settings-row-stacked">
                    <div className="settings-row-main">
                      <div className="settings-row-info">
                        <label className="settings-row-label">Review prompt template</label>
                        <p className="transport-hint">
                          Leave blank to use the built-in <code>JIRA_PROMPT_TEMPLATE_REVIEW</code> preset.
                        </p>
                      </div>
                      {reviewLoopReviewPrompt.trim() !== '' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setReviewLoopReviewPrompt('')}
                        >
                          Reset to preset
                        </button>
                      )}
                    </div>
                    <textarea
                      className="settings-input settings-textarea mono"
                      rows={6}
                      value={reviewLoopReviewPrompt}
                      placeholder={JIRA_PROMPT_TEMPLATE_REVIEW}
                      disabled={busy}
                      onChange={(e) => setReviewLoopReviewPrompt(e.target.value)}
                    />
                  </div>
                </details>
              </>
            )}
          </SectionCard>
        </div>
      )}

      {type === 'jira' && (
        <div id="section-epic-orchestration">
          <SectionCard title="Epic orchestration" icon="code">
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <label className="settings-row-label">Enable epic orchestration mode</label>
                  <p className="transport-hint">
                    Applied to the <code>Epic</code> issue type when an epic carries{' '}
                    <code>agent-ready</code> and implementation approval. Before approval, the
                    normal Epic planning template runs unchanged. After approval, one Pocket Agent
                    orchestrator delivers the epic’s child tickets sequentially in dependency order
                    inside a server-minted epic worktree, and runs an epic-wide review loop if the
                    epic also carries{' '}
                    <code>
                      {epicOrchReviewTriggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL}
                    </code>
                    .
                  </p>
                </div>
                <div className="settings-row-control">
                  <label className="switch">
                    <input
                      type="checkbox"
                      checked={epicOrchEnabled}
                      disabled={busy}
                      onChange={(e) => {
                        setEpicOrchEnabled(e.target.checked);
                        if (
                          e.target.checked &&
                          !epicOrchOrchestratorAgent &&
                          pocketAgents.length > 0
                        ) {
                          setEpicOrchOrchestratorAgent(pocketAgents[0]!.id);
                        }
                      }}
                    />
                    <span className="switch-track" aria-hidden="true" />
                  </label>
                </div>
              </div>
            </div>

            {epicOrchEnabled && (
              <>
                <SelectRowNative
                  busy={busy}
                  label="Orchestrator Pocket Agent"
                  value={epicOrchOrchestratorAgent}
                  options={[
                    { value: '', label: 'Select a Pocket Agent…' },
                    ...pocketAgents.map((w) => ({ value: w.id, label: w.name })),
                    ...(epicOrchOrchestratorAgent !== '' &&
                    !pocketAgents.some((w) => w.id === epicOrchOrchestratorAgent)
                      ? [
                          {
                            value: epicOrchOrchestratorAgent,
                            label: `${epicOrchOrchestratorAgent} (deleted)`,
                          },
                        ]
                      : []),
                  ]}
                  help="Pocket Agent that sequences child workers and epic-wide review rounds. Its tool subset is restricted to subagent tools, epic ledger tools, Jira MCP, and read-only tools."
                  onChange={setEpicOrchOrchestratorAgent}
                />
                <SelectRowNative
                  busy={busy}
                  label="Orchestrator model"
                  value={resolvePlannerModelSelection(plannerModels, epicOrchOrchestratorModel)}
                  options={buildPlannerModelSelectOptions(
                    plannerModels,
                    plannerProviders,
                    "This Pocket Agent's default model",
                    epicOrchOrchestratorModel,
                  )}
                  help="Optional planner model override for the epic orchestrator Pocket Agent."
                  onChange={setEpicOrchOrchestratorModel}
                />
                <SelectRowNative
                  busy={busy}
                  label="Default worker agent"
                  value={epicOrchDefaultWorkerAgent}
                  options={[
                    {
                      value: '',
                      label: !isPocketAgent
                        ? `Use webhook agent (${selectedAgent?.displayName ?? agent})`
                        : 'Select a coding agent…',
                    },
                    ...structuredAgents.map((a) => ({
                      value: a.id,
                      label: a.available ? a.displayName : `${a.displayName} (not installed)`,
                    })),
                  ]}
                  help="Fallback coding agent when a child has neither agent: labels nor an agent requested in its description."
                  onChange={setEpicOrchDefaultWorkerAgent}
                />
                <TextRow
                  label="Default worker model"
                  value={epicOrchDefaultWorkerModel}
                  busy={busy}
                  placeholder="agent default"
                  help="Optional default worker model when a child specifies no model: label or description override."
                  onChange={setEpicOrchDefaultWorkerModel}
                />
                <TextRow
                  label="Epic Link field id"
                  value={epicOrchLinkFieldId}
                  busy={busy}
                  placeholder={DEFAULT_EPIC_LINK_FIELD_ID}
                  help='Jira field linking children to the epic (default "Epic Link" queries "Epic Link" = KEY OR parent = KEY; use "parent" on Jira Cloud without an Epic Link field, or "customfield_10108" for a specific custom field).'
                  onChange={setEpicOrchLinkFieldId}
                />
                <TextRow
                  label="Epic review label"
                  value={epicOrchReviewTriggerLabel}
                  busy={busy}
                  placeholder={DEFAULT_REVIEW_LOOP_TRIGGER_LABEL}
                  help="When this label is present on an approved Epic, one read-only reviewer reviews the whole epic after all children finish."
                  onChange={setEpicOrchReviewTriggerLabel}
                />

                <div className="settings-row settings-row-stacked">
                  <div className="settings-row-info">
                    <label className="settings-row-label">Reviewer list (priority order)</label>
                    <p className="transport-hint">
                      Used when the epic carries{' '}
                      <code>
                        {epicOrchReviewTriggerLabel.trim() || DEFAULT_REVIEW_LOOP_TRIGGER_LABEL}
                      </code>
                      . Picks the first reviewer whose model family differs from the child workers’
                      families; falls back to the first entry with a bold same-model-family warning
                      if none differs.
                    </p>
                  </div>
                  <div className="webhook-map-list">
                    {epicOrchReviewers.map((row, idx) => {
                      const rowModels = modelsForCodingAgent(row.agent);
                      const rowInfo = agents.find((a) => a.id === row.agent) ?? null;
                      const rowFamily = inferModelFamily(
                        row.agent,
                        row.model.trim() ||
                          rowInfo?.defaultModel ||
                          rowInfo?.staticModels?.[0]?.value ||
                          null,
                      );
                      return (
                        <div key={row.id} className="project-map-row">
                          <span className="transport-hint mono" style={{ minWidth: '1.5rem' }}>
                            #{idx + 1}
                          </span>
                          <select
                            className="settings-select"
                            aria-label={`Epic reviewer ${idx + 1} agent`}
                            value={row.agent}
                            disabled={busy}
                            onChange={(e) =>
                              updateEpicOrchReviewer(row.id, { agent: e.target.value })
                            }
                          >
                            {structuredAgents.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.displayName}
                              </option>
                            ))}
                            {!structuredAgents.some((a) => a.id === row.agent) && (
                              <option value={row.agent}>{row.agent}</option>
                            )}
                          </select>
                          <input
                            className="settings-input mono"
                            type="text"
                            aria-label={`Epic reviewer ${idx + 1} model`}
                            list={`epic-orch-reviewer-models-${row.id}`}
                            placeholder="agent default model"
                            value={row.model}
                            disabled={busy}
                            onChange={(e) =>
                              updateEpicOrchReviewer(row.id, { model: e.target.value })
                            }
                          />
                          {rowModels.length > 0 && (
                            <datalist id={`epic-orch-reviewer-models-${row.id}`}>
                              {rowModels.map((m) => (
                                <option key={m.value} value={m.value} />
                              ))}
                            </datalist>
                          )}
                          <span className="transport-hint mono" title="Inferred model family">
                            {rowFamily}
                          </span>
                          <button
                            type="button"
                            disabled={busy || idx === 0}
                            title="Move up"
                            onClick={() => moveEpicOrchReviewer(idx, -1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            disabled={busy || idx === epicOrchReviewers.length - 1}
                            title="Move down"
                            onClick={() => moveEpicOrchReviewer(idx, 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="webhook-map-remove"
                            disabled={busy}
                            onClick={() => removeEpicOrchReviewer(row.id)}
                          >
                            Remove
                          </button>
                        </div>
                      );
                    })}
                    <div>
                      <button type="button" disabled={busy} onClick={addEpicOrchReviewer}>
                        Add reviewer
                      </button>
                    </div>
                  </div>
                </div>

                <NumberRow
                  label="Max review rounds"
                  value={epicOrchMaxRounds}
                  min={1}
                  max={MAX_REVIEW_LOOP_MAX_ROUNDS}
                  step={1}
                  help={`Server-enforced cap on epic-wide review rounds (default ${DEFAULT_REVIEW_LOOP_MAX_ROUNDS}). Action budget scales to children × (maxRounds + 1) × 2 (e.g. ${epicOrchestrationActionBudget(3, epicOrchMaxRounds)} actions for 3 children).`}
                  busy={busy}
                  onChange={setEpicOrchMaxRounds}
                />

                <div className="settings-row">
                  <div className="settings-row-main">
                    <div className="settings-row-info">
                      <label className="settings-row-label">
                        Workers inherit skip-permissions
                      </label>
                      <p className="transport-hint">
                        {epicOrchWorkersInheritSkipPermissions
                          ? 'Child workers inherit skip-permissions when this webhook also has Skip tool approvals enabled. The read-only epic reviewer never inherits skip-permissions.'
                          : 'Off by default. Child workers pause for human tool approvals in the browser, with no timeout.'}
                      </p>
                    </div>
                    <div className="settings-row-control">
                      <label className="switch">
                        <input
                          type="checkbox"
                          checked={epicOrchWorkersInheritSkipPermissions}
                          disabled={busy}
                          onChange={(e) =>
                            setEpicOrchWorkersInheritSkipPermissions(e.target.checked)
                          }
                        />
                        <span className="switch-track" aria-hidden="true" />
                      </label>
                    </div>
                  </div>
                </div>
                {epicOrchWorkersInheritSkipPermissions && (
                  <div className="webhook-danger-callout" role="note">
                    <strong>Child workers will run unattended</strong> whenever “Skip tool
                    approvals” below is also enabled. Anyone who can approve an Epic in Jira can
                    trigger shell and file edits inside the epic worktree across its child tickets.
                    Keep the reviewer read-only check and narrow Jira filters enabled.
                  </div>
                )}

                {epicOrchEnabled && csvToList(excludeActors).length === 0 && (
                  <div className="warn-callout" role="alert">
                    Epic orchestration requires at least one <strong>Agent actor</strong> in the
                    Jira filter above (e.g. your bot Jira account) so the orchestrator&rsquo;s own
                    comments and transitions on the epic and its children are suppressed as echoes
                    instead of re-triggering this webhook.
                  </div>
                )}

                <div className="settings-row">
                  <div className="settings-row-main">
                    <div className="settings-row-info">
                      <label className="settings-row-label" htmlFor="epic-orch-jira-mcp">
                        Jira MCP registry
                      </label>
                      <p className="transport-hint">
                        Optional: bind Jira child prefetch, comments, transitions, and label
                        updates to one specific MCP registry. Required if more than one enabled
                        registry exposes Jira tools.
                      </p>
                    </div>
                    <div className="settings-row-control">
                      <select
                        id="epic-orch-jira-mcp"
                        className="settings-select"
                        value={epicOrchJiraMcpRegistryId}
                        disabled={busy}
                        onChange={(e) => setEpicOrchJiraMcpRegistryId(e.target.value)}
                      >
                        <option value="">Auto (sole Jira MCP registry)</option>
                        {mcpRegistries.map((reg) => (
                          <option key={reg.id} value={reg.id}>
                            {reg.name}
                            {reg.enabled ? '' : ' (disabled)'}
                          </option>
                        ))}
                        {epicOrchJiraMcpRegistryId &&
                          !mcpRegistries.some((r) => r.id === epicOrchJiraMcpRegistryId) && (
                            <option value={epicOrchJiraMcpRegistryId}>
                              {epicOrchJiraMcpRegistryId} (deleted)
                            </option>
                          )}
                      </select>
                    </div>
                  </div>
                </div>

                <details className="webhook-advanced-prompts">
                  <summary className="transport-hint">
                    Advanced: custom epic orchestrator &amp; review prompt templates
                  </summary>
                  <div className="settings-row settings-row-stacked">
                    <div className="settings-row-main">
                      <div className="settings-row-info">
                        <label className="settings-row-label">
                          Epic orchestrator prompt template
                        </label>
                        <p className="transport-hint">
                          Leave blank to use the built-in{' '}
                          <code>JIRA_PROMPT_TEMPLATE_EPIC_ORCHESTRATOR</code> preset.
                        </p>
                      </div>
                      {epicOrchOrchestratorPrompt.trim() !== '' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setEpicOrchOrchestratorPrompt('')}
                        >
                          Reset to preset
                        </button>
                      )}
                    </div>
                    <textarea
                      className="settings-input settings-textarea mono"
                      rows={6}
                      value={epicOrchOrchestratorPrompt}
                      placeholder={JIRA_PROMPT_TEMPLATE_EPIC_ORCHESTRATOR}
                      disabled={busy}
                      onChange={(e) => setEpicOrchOrchestratorPrompt(e.target.value)}
                    />
                  </div>
                  <div className="settings-row settings-row-stacked">
                    <div className="settings-row-main">
                      <div className="settings-row-info">
                        <label className="settings-row-label">Epic review prompt template</label>
                        <p className="transport-hint">
                          Leave blank to use the built-in{' '}
                          <code>JIRA_PROMPT_TEMPLATE_EPIC_REVIEW</code> preset.
                        </p>
                      </div>
                      {epicOrchReviewPrompt.trim() !== '' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setEpicOrchReviewPrompt('')}
                        >
                          Reset to preset
                        </button>
                      )}
                    </div>
                    <textarea
                      className="settings-input settings-textarea mono"
                      rows={6}
                      value={epicOrchReviewPrompt}
                      placeholder={JIRA_PROMPT_TEMPLATE_EPIC_REVIEW}
                      disabled={busy}
                      onChange={(e) => setEpicOrchReviewPrompt(e.target.value)}
                    />
                  </div>
                </details>
              </>
            )}
          </SectionCard>
        </div>
      )}

      <div id="section-approvals">
        <SectionCard title="Approvals" icon="shield">
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label">Skip tool approvals</label>
                <p className="transport-hint">
                  {skipPermissions
                    ? 'Every tool call runs immediately, unattended.'
                    : 'Approvals go to the browser. A delivery that needs one waits — indefinitely — until you answer it, and you get a notification.'}
                </p>
              </div>
              <div className="settings-row-control">
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={skipPermissions}
                    disabled={busy}
                    onChange={(e) => setSkipPermissions(e.target.checked)}
                    aria-label="Skip tool approvals"
                  />
                  <span className="switch-track" />
                </label>
              </div>
            </div>
          </div>
          {selectedAgent?.providerDisclosure && (
            <div className="warn-callout" role="note">
              {selectedAgent.providerDisclosure}
            </div>
          )}
          {selectedAgent?.approvalDisclosure && (
            <div className="warn-callout" role="note">
              {selectedAgent.approvalDisclosure}
            </div>
          )}
          {skipPermissions && (
            // Stronger than the cron editor's warning, and the difference is
            // material: a cron job's prompt is written by the operator, this one
            // is built partly from text an outsider typed into a ticket (Jira) or
            // embedded in a build trigger, which can carry a commit message from
            // anyone with push access (Bamboo).
            <div className="warn-callout" role="alert">
              This webhook will run with every tool approval bypassed, on a prompt built partly from{' '}
              {type === 'bamboo'
                ? "text embedded in a Bamboo build trigger (which can include a commit message from anyone with push access)"
                : isForgejoType
                  ? 'text someone else wrote in Forgejo'
                  : 'text someone else wrote in Jira'}
              . It will edit files and run commands without asking. Consider a per-delivery worktree
              {type === 'bamboo'
                ? ' and a plan-key filter'
                : type === 'forgejo-actions'
                  ? ' and a repository filter'
                  : ' and a required label'}.
            </div>
          )}
          <NumberRow
            label="Deliveries running at once"
            value={maxConcurrent}
            min={1}
            max={10}
            busy={busy}
            help="How many runs this webhook may have actually going at once. Over this, a delivery is recorded and dropped — this cap counts running agents, so it is not relieved by the directory queue. Webhook runs are also capped globally so two session slots always stay free for you."
            onChange={setMaxConcurrent}
          />
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <label className="settings-row-label">Keep payloads</label>
                <p className="transport-hint">
                  Stores each delivery&rsquo;s JSON so a filter or template can be debugged. Bounded,
                  and secret-shaped fields are removed before saving.
                </p>
              </div>
              <div className="settings-row-control">
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={storePayloads}
                    disabled={busy}
                    onChange={(e) => setStorePayloads(e.target.checked)}
                    aria-label="Keep payloads"
                  />
                  <span className="switch-track" />
                </label>
              </div>
            </div>
          </div>
        </SectionCard>
      </div>

      <div className="cron-save-bar">
        <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
          {isNew ? 'Create webhook' : 'Save changes'}
        </button>
        {!isNew && (
          <>
            <button type="button" disabled={busy} onClick={() => void sendTest()}>
              <Icon name="play" size={16} />
              Send test delivery
            </button>
            {confirmingDelete ? (
              <button
                type="button"
                className="danger primary-danger"
                disabled={busy}
                onClick={() => void remove()}
              >
                Really delete? Deliveries are kept.
              </button>
            ) : (
              <button type="button" className="danger" onClick={() => setConfirmingDelete(true)}>
                <Icon name="trash" size={16} />
                Delete
              </button>
            )}
          </>
        )}
      </div>

      {!isNew && (
        <div id="section-deliveries">
          <SectionCard title="Deliveries" icon="terminal">
            {counts !== null && counts.total > 0 && (
              <p className="transport-hint">
                {counts.total} received · {counts.ran} ran · {counts.filtered} filtered ·{' '}
                {counts.rejected} rejected{' '}
                <button type="button" className="linkish" onClick={() => setShowNoise((v) => !v)}>
                  {showNoise ? 'Hide' : 'Show'} the ones that did not run
                </button>
              </p>
            )}
            {visibleDeliveries.length === 0 ? (
              <p className="transport-hint">
                {deliveries.length === 0
                  ? `No deliveries yet. Until one arrives, nothing confirms ${type === 'bamboo' ? 'Bamboo' : isForgejoType ? 'Forgejo' : 'Jira'} can reach this server.`
                  : 'No deliveries have started a run.'}
              </p>
            ) : (
              <div className="webhook-history-panel" style={{ border: 'none', background: 'transparent' }}>
                {visibleDeliveries.map((d) => {
                  const remoteLabel = d.remoteHostId !== null ? deliveryHostLabel(d.remoteHostId) : null;
                  const remoteRoute = remoteDeliveryRoute(d);
                  const remoteReachable =
                    d.remoteHostId !== null && remoteRoute !== null && (remoteHosts?.routingId(d.remoteHostId) ?? null) !== null;
                  const remoteState = remoteLabel !== null ? remoteDeliveryStateText(d, remoteLabel) : null;
                  const openable =
                    d.remoteHostId !== null
                      ? remoteReachable
                      : d.sessionId !== null || d.agentSessionId !== null || d.plannerChatId !== null;
                  return (
                    <div key={d.id} className={`history-row${DID_NOT_RUN.has(d.status) ? ' inert' : ''}`}>
                      <button
                        type="button"
                        className="history-row-main"
                        disabled={!openable}
                        onClick={() => openDelivery(d)}
                        title={
                          openable
                            ? remoteLabel !== null
                              ? `Open this delivery’s transcript on ${remoteLabel}`
                              : 'Open this delivery’s transcript'
                            : remoteLabel !== null && remoteRoute !== null
                              ? `Ran on ${remoteLabel} — open it through the Hub`
                              : (d.reason ?? 'No transcript available')
                        }
                      >
                        <div className="history-row-primary">
                          <WebhookStatusIcon status={d.status} />

                          {remoteLabel !== null && (
                            <span className="history-host-tag" title={`Ran on ${remoteLabel}`}>
                              {remoteLabel}
                            </span>
                          )}
                          {remoteState !== null && <span className="history-remote-state">{remoteState}</span>}

                          {d.issueKey && (
                            <span className="jira-issue-badge">{d.issueKey}</span>
                          )}

                          {d.event && (
                            <span className="jira-event-badge">
                              {d.event.replace(/^jira:/, '').replace(/^issue_/, '')}
                            </span>
                          )}

                          {d.actor && (
                            <span className="history-row-actor">by {d.actor}</span>
                          )}

                          {(d.trigger === 'test' || d.trigger === 'retry') && (
                            <span className="history-test-tag">{d.trigger}</span>
                          )}

                          {d.routedToPushingSession && (
                            <span
                              className="history-push-routed-tag"
                              title={
                                d.pushWatchId
                                  ? `Routed directly to the pushing coding session (watch ${d.pushWatchId})`
                                  : 'Routed directly to the pushing coding session'
                              }
                            >
                              pushing session
                            </span>
                          )}

                          {d.skipPermissionsEnabled && (
                            <Icon
                              name="shield"
                              size={13}
                              className="cron-shield"
                              aria-label="Approvals bypassed"
                            />
                          )}
                        </div>

                        <div className="history-row-secondary">
                          <span className="history-row-time">{formatRelative(d.receivedAt)}</span>
                          {d.remoteRef !== null && !remoteReachable && (
                            <span className="delivery-reason">
                              <code>{d.remoteRef}</code> on {remoteLabel} — open through the Hub
                            </span>
                          )}
                          {d.reason !== null && <span className="delivery-reason">{d.reason}</span>}
                          {d.pushRoutingFallbackReason !== null && (
                            <span
                              className="delivery-fallback-reason"
                              title={
                                d.pushWatchId
                                  ? `Push-session routing fallback (watch ${d.pushWatchId})`
                                  : 'Push-session routing fallback'
                              }
                            >
                              Push routing fallback: {d.pushRoutingFallbackReason}
                            </span>
                          )}
                          {d.error !== null && <span className="history-row-error">{d.error}</span>}
                        </div>
                      </button>
                      <div className="history-row-actions" style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        {d.status === 'filtered' &&
                          d.routeSuggestion &&
                          d.routeSuggestion.confirmedAt === null &&
                          d.routeSuggestion.dismissedAt === null && (
                            <>
                              <button
                                type="button"
                                className="primary"
                                disabled={busy}
                                title={`Map ${d.routeSuggestion.routeKey} → ${d.routeSuggestion.workspaceLabel ?? d.routeSuggestion.cwd}`}
                                onClick={() =>
                                  void acceptRouteSuggestion(
                                    d.routeSuggestion!.routeKey,
                                    d.routeSuggestion!.cwd,
                                  )
                                }
                              >
                                Accept
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                title={`Dismiss suggestion for ${d.routeSuggestion.routeKey}`}
                                onClick={() => void dismissRouteSuggestion(d.routeSuggestion!.routeKey)}
                              >
                                Dismiss
                              </button>
                            </>
                          )}
                        <RetryDeliveryButton
                          delivery={d}
                          onRetried={(outcome) => {
                            void loadDeliveries().then(() => setError(retryOutcomeMessage(outcome)));
                          }}
                          onError={setError}
                          onApiError={onApiError}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </SectionCard>
        </div>
      )}
        </div>

        <nav className="webhook-editor-nav" aria-label="Sections">
          <div className="webhook-editor-nav-title">On this page</div>
          <div className="webhook-editor-nav-list">
            {navSections.map((sec) => (
              <button
                key={sec.id}
                type="button"
                className={`webhook-editor-nav-item${activeSection === sec.id ? ' active' : ''}`}
                onClick={() => scrollToSection(sec.id)}
              >
                <Icon name={sec.icon} size={14} className="webhook-editor-nav-icon" />
                <span>{sec.title}</span>
              </button>
            ))}
          </div>
          <div className="webhook-editor-nav-actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
              {isNew ? 'Create webhook' : 'Save changes'}
            </button>
          </div>
        </nav>
      </div>

      {saveStatus !== null && (
        <ConfirmDialog
          title={saveStatus.type === 'success' ? 'Saved' : 'Error'}
          body={saveStatus.message}
          confirmLabel="OK"
          danger={saveStatus.type === 'error'}
          hideCancel
          onConfirm={() => setSaveStatus(null)}
          onCancel={() => setSaveStatus(null)}
        />
      )}
    </div>
  );

  if (!onBack) return body;
  return (
    <div className="app">
      <header className="home-bar">
        <button type="button" className="round-btn" onClick={onBack} aria-label="Back">
          <Icon name="chevron-left" size={20} />
        </button>
        <div className="home-title">
          <strong>{isNew ? 'New webhook' : name || 'Webhook'}</strong>
        </div>
      </header>
      {body}
    </div>
  );
}
