import type {
  ForgejoActionsBuildState,
  ForgejoActionsWebhookFilter,
} from '@pocketagent/protocol';
import {
  FORGEJO_REPO_RE,
  extractForgejoActionsSources,
} from '@pocketagent/protocol';
import { resolveMappedPromptTemplate } from './template-routing.js';
import type { FilterVerdict, ProjectRouteVerdict } from './jira.js';

/**
 * Pure parser, filter, routing and description helpers for Forgejo Actions
 * webhooks (`type: 'forgejo-actions'`), targeting Forgejo 15.0.12 native
 * `action_run_failure` / `action_run_recover` (first success after failure) /
 * `action_run_success` / `action_run_cancelled` events, while also parsing
 * Forgejo v17+ / Gitea `workflow_run` payloads defensively.
 */

export interface ForgejoActionsEventFacts {
  /** e.g. `action_run_failure`, `action_run_recover`, `action_run_success`, `action_run_cancelled`. */
  event: string;
  /** Validated `owner/repo` full name, used structurally for routing. */
  repoFullName: string;
  /** `<owner>/<repo>:<workflow>` (or `<owner>/<repo>` if workflow is absent), for `per-issue` grouping. */
  subjectKey: string;
  workflow: string | null;
  runId: string | null;
  runNumber: number | null;
  title: string | null;
  branch: string | null;
  ref: string | null;
  sha: string | null;
  buildState: ForgejoActionsBuildState;
  runUrl: string | null;
  /** Primary repository URL (clone/ssh/html) for PA-170 auto-route matching. */
  repositoryUrl: string | null;
  /** All repository URLs present in the payload (clone_url, ssh_url, html_url). */
  repositoryUrls: string[];
  actor: string | null;
  actorNames: string[];
  /** Always null unless a signed dispatch timestamp is present; replay protection uses body_hash. */
  timestamp: number | null;
}

export type ForgejoActionsParseResult =
  | { ok: true; facts: ForgejoActionsEventFacts }
  | { ok: false; reason: string };

export interface ForgejoHeaderHints {
  headerEvent?: string | null;
  headerEventType?: string | null;
}

export function parseForgejoActionsEvent(
  payload: unknown,
  hints?: ForgejoHeaderHints,
): ForgejoActionsParseResult {
  const {
    root,
    runObj,
    runSrc,
    eventPayload,
    repo,
    repoOwner,
    sender,
    triggerUser,
    eventSender,
  } = extractForgejoActionsSources(payload);

  const rawRepoFullName =
    str(repo['full_name']).trim() ||
    (str(repoOwner['login'] ?? repoOwner['username'] ?? repo['owner_name']).trim() &&
    str(repo['name']).trim()
      ? `${str(repoOwner['login'] ?? repoOwner['username'] ?? repo['owner_name']).trim()}/${str(repo['name']).trim()}`
      : '');

  if (rawRepoFullName === '') {
    return {
      ok: false,
      reason: 'The Forgejo payload carried no repository "full_name", so there is nothing to route by.',
    };
  }
  if (!FORGEJO_REPO_RE.test(rawRepoFullName)) {
    return {
      ok: false,
      reason: `"${clip(rawRepoFullName)}" is not a valid Forgejo repository name (expected owner/repo).`,
    };
  }

  const hasRunShape =
    Object.keys(runObj).length > 0 ||
    'workflow_id' in root ||
    'index_in_repo' in root ||
    'commit_sha' in root ||
    'head_sha' in root ||
    String(hints?.headerEventType ?? hints?.headerEvent ?? '')
      .toLowerCase()
      .startsWith('action_run') ||
    String(hints?.headerEvent ?? '').toLowerCase() === 'workflow_run';

  if (!hasRunShape) {
    return {
      ok: false,
      reason: 'The payload does not look like a Forgejo Actions run event.',
    };
  }

  const headerEventType = (hints?.headerEventType ?? '').trim().toLowerCase();
  const headerEvent = (hints?.headerEvent ?? '').trim().toLowerCase();
  const bodyEvent = str(root['event']).trim().toLowerCase();
  const bodyAction = str(root['action']).trim().toLowerCase();
  const rawStatus = (str(runSrc['conclusion']) || str(runSrc['status'])).trim().toLowerCase();

  const resolvedEvent =
    pickActionEvent(headerEventType) ||
    pickActionEvent(headerEvent) ||
    pickActionEvent(bodyEvent) ||
    deriveEventFromActionStatus(bodyAction, rawStatus);

  const buildState = normalizeBuildState(resolvedEvent, bodyAction, rawStatus);

  const workflowRaw =
    str(runSrc['workflow_id']) ||
    str(asRecord(root['workflow'])['path']) ||
    str(asRecord(root['workflow'])['name']) ||
    str(runSrc['path']) ||
    str(runSrc['name']);
  const workflow = cleanWorkflowId(workflowRaw) || null;

  const runId = str(runSrc['id']) || null;
  const runNumber =
    parseIntOrNull(str(runSrc['index_in_repo'])) ??
    parseIntOrNull(str(runSrc['run_number'])) ??
    parseIntOrNull(str(runSrc['id'])) ??
    null;

  const ref =
    str(runSrc['ref']) || str(eventPayload['ref']) || str(runSrc['prettyref']) || null;
  const branch =
    str(runSrc['head_branch']) ||
    (ref !== null ? stripRefPrefix(ref) : null) ||
    (str(runSrc['prettyref']) ? stripRefPrefix(str(runSrc['prettyref'])) : null) ||
    null;
  const sha = str(runSrc['commit_sha']) || str(runSrc['head_sha']) || null;
  const title = str(runSrc['title']) || str(runSrc['display_title']) || null;
  const runUrl = str(runSrc['html_url']) || str(runSrc['url']) || null;

  const repositoryUrls = Array.from(
    new Set(
      [str(repo['clone_url']), str(repo['ssh_url']), str(repo['html_url'])]
        .map((u) => u.trim())
        .filter((u) => u !== ''),
    ),
  );
  const repositoryUrl = repositoryUrls[0] ?? null;

  const actorCandidates = [
    str(sender['login']),
    str(sender['username']),
    str(sender['full_name']),
    str(sender['email']),
    str(triggerUser['login']),
    str(triggerUser['username']),
    str(triggerUser['full_name']),
    str(triggerUser['email']),
    str(eventSender['login']),
    str(eventSender['username']),
    str(eventSender['full_name']),
    str(eventSender['email']),
  ].filter((s) => s.trim() !== '');
  const actorNames = Array.from(new Set(actorCandidates));
  const actor =
    str(sender['full_name']) ||
    str(sender['login']) ||
    str(sender['username']) ||
    str(triggerUser['full_name']) ||
    str(triggerUser['login']) ||
    str(triggerUser['username']) ||
    str(eventSender['full_name']) ||
    str(eventSender['login']) ||
    str(eventSender['username']) ||
    null;

  const subjectKey = workflow ? `${rawRepoFullName}:${workflow}` : rawRepoFullName;

  return {
    ok: true,
    facts: {
      event: resolvedEvent,
      repoFullName: rawRepoFullName,
      subjectKey,
      workflow,
      runId,
      runNumber,
      title,
      branch,
      ref,
      sha,
      buildState,
      runUrl,
      repositoryUrl,
      repositoryUrls,
      actor,
      actorNames,
      timestamp: null,
    },
  };
}

export function evaluateForgejoActionsFilter(
  filter: ForgejoActionsWebhookFilter,
  facts: ForgejoActionsEventFacts,
): FilterVerdict {
  if (nonEmpty(filter.repositories)) {
    if (!filter.repositories.some((r) => eq(r, facts.repoFullName))) {
      return {
        matched: false,
        reason: `Repository ${facts.repoFullName} is not one of ${list(filter.repositories)}.`,
      };
    }
  }

  if (nonEmpty(filter.workflows)) {
    if (facts.workflow === null || !filter.workflows.some((w) => eq(w, facts.workflow))) {
      return {
        matched: false,
        reason: `Workflow ${facts.workflow ?? '(none)'} is not one of ${list(filter.workflows)}.`,
      };
    }
  }

  if (nonEmpty(filter.branches)) {
    if (facts.branch === null || !filter.branches.some((b) => eq(b, facts.branch))) {
      return {
        matched: false,
        reason: `Branch ${facts.branch ?? '(none)'} is not one of ${list(filter.branches)}.`,
      };
    }
  }

  if (nonEmpty(filter.buildStates) && !filter.buildStates.includes(facts.buildState)) {
    return {
      matched: false,
      reason: `Build state ${facts.buildState} is not one of ${list(filter.buildStates)}.`,
    };
  }

  if (nonEmpty(filter.excludeActors) && facts.actorNames.length > 0) {
    const hit = filter.excludeActors.some((want) =>
      facts.actorNames.some((got) => eq(want, got)),
    );
    if (hit) {
      return {
        matched: false,
        reason: `Actor ${facts.actor ?? facts.actorNames[0]} is excluded.`,
      };
    }
  }

  return { matched: true };
}

/**
 * Decide which directory a Forgejo delivery runs in (`repoMap` keyed on `owner/repo`).
 * Shared by both `forgejo-actions` and `forgejo-issue`.
 */
export function resolveForgejoRepoRoute(
  map: { repo: string; cwd: string }[],
  defaultCwd: string,
  repoFullName: string | null,
): ProjectRouteVerdict {
  if (map.length === 0) return { matched: true, cwd: defaultCwd };
  const hit =
    repoFullName === null ? undefined : map.find((e) => eq(e.repo, repoFullName));
  if (hit === undefined) {
    const mapped = list(map.map((e) => e.repo));
    return {
      matched: false,
      reason: `Repository ${repoFullName ?? '(none)'} has no directory mapping (mapped: ${mapped}).`,
    };
  }
  return { matched: true, cwd: hit.cwd };
}

export function resolvePromptTemplateByForgejoBuildState(
  map: { buildState: string; promptTemplate: string }[],
  defaultTemplate: string,
  buildState: string | null,
): string {
  return resolveMappedPromptTemplate(
    map.map((e) => ({ key: e.buildState, promptTemplate: e.promptTemplate })),
    defaultTemplate,
    buildState,
  );
}

export function describeForgejoActionsFilter(filter: ForgejoActionsWebhookFilter): string {
  const parts: string[] = [];
  if (nonEmpty(filter.buildStates)) parts.push(filter.buildStates.join(', '));
  if (nonEmpty(filter.repositories)) parts.push(filter.repositories.join(', '));
  if (nonEmpty(filter.workflows)) parts.push(filter.workflows.join(', '));
  if (nonEmpty(filter.branches)) parts.push(`branch ${filter.branches.join(', ')}`);
  if (nonEmpty(filter.excludeActors)) parts.push(`not ${filter.excludeActors.join(', ')}`);
  return parts.length > 0 ? `Forgejo Actions · ${parts.join(' · ')}` : 'Forgejo build events · everything';
}

function pickActionEvent(raw: string): string {
  if (
    raw === 'action_run_failure' ||
    raw === 'action_run_recover' ||
    raw === 'action_run_success' ||
    raw === 'action_run_cancelled' ||
    raw === 'workflow_run'
  ) {
    return raw;
  }
  return '';
}

function deriveEventFromActionStatus(action: string, status: string): string {
  if (action === 'recover' || action === 'recovered' || status === 'recovered') {
    return 'action_run_recover';
  }
  if (action === 'failure' || action === 'failed' || status === 'failure' || status === 'failed') {
    return 'action_run_failure';
  }
  if (action === 'cancelled' || action === 'canceled' || status === 'cancelled' || status === 'canceled') {
    return 'action_run_cancelled';
  }
  if (action === 'success' || action === 'succeeded' || status === 'success' || status === 'succeeded') {
    return 'action_run_success';
  }
  return 'action_run';
}

function normalizeBuildState(
  event: string,
  action: string,
  status: string,
): ForgejoActionsBuildState {
  if (event === 'action_run_recover' || action === 'recover' || action === 'recovered' || status === 'recovered') {
    return 'Recovered';
  }
  if (event === 'action_run_failure' || action === 'failure' || action === 'failed' || status === 'failure' || status === 'failed') {
    return 'Failed';
  }
  if (event === 'action_run_cancelled' || action === 'cancelled' || action === 'canceled' || status === 'cancelled' || status === 'canceled') {
    return 'Cancelled';
  }
  if (event === 'action_run_success' || action === 'success' || action === 'succeeded' || status === 'success' || status === 'succeeded') {
    return 'Successful';
  }
  return 'Unknown';
}

function cleanWorkflowId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Normalize `.forgejo/workflows/ci.yml` or `.github/workflows/ci.yml` -> `ci.yml`
  const m = /(?:\.forgejo|\.gitea|\.github)\/workflows\/(.+)$/.exec(trimmed);
  const name = (m?.[1] ?? trimmed).replace(/[^A-Za-z0-9_.-]/g, '-');
  return name.slice(0, 80);
}

function stripRefPrefix(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length);
  if (ref.startsWith('refs/tags/')) return ref.slice('refs/tags/'.length);
  return ref;
}

function parseIntOrNull(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  return Number(raw);
}

function nonEmpty<T>(v: T[] | undefined): v is T[] {
  return Array.isArray(v) && v.length > 0;
}

function eq(a: string, b: string | null): boolean {
  return b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();
}

function list(values: string[]): string {
  return values.map((v) => `"${v}"`).join(', ');
}

function clip(value: string, max = 40): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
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
