import type { ForgejoIssueWebhookFilter } from '@pocketagent/protocol';
import {
  DEFAULT_ECHO_GRACE_SECONDS,
  FORGEJO_ISSUE_KEY_RE,
  FORGEJO_REPO_RE,
} from '@pocketagent/protocol';
import { resolveMappedPromptTemplate } from './template-routing.js';
import type { FilterVerdict, JiraIssueRunActivity } from './jira.js';
import type { ForgejoHeaderHints } from './forgejo-actions.js';

/**
 * Pure parser, filter, template resolution and description helpers for Forgejo
 * issue webhooks (`type: 'forgejo-issue'`), modeled after `jira.ts`.
 */

export interface ForgejoIssueEventFacts {
  /** Normalized `<baseEvent>:<action>`, e.g. `issues:opened`, `issues:labeled`, `issue_comment:created`. */
  event: string;
  baseEvent: 'issues' | 'issue_comment';
  action: string;
  /** Validated `owner/repo` full name, used structurally for routing. */
  repoFullName: string;
  issueNumber: number;
  /** Validated `<owner>/<repo>#<number>`, used structurally for per-issue cache & titles. */
  issueKey: string;
  title: string | null;
  state: 'open' | 'closed' | null;
  labels: string[];
  /** Candidate assignee names (`login`, `username`, `full_name`) for case-insensitive matching. */
  assignees: string[];
  /** True when the payload is for a pull request rather than a plain issue. */
  isPullRequest: boolean;
  /** Primary repository URL (clone/ssh/html) for PA-170 auto-route matching. */
  repositoryUrl: string | null;
  repositoryUrls: string[];
  actor: string | null;
  actorNames: string[];
  /** Always null; replay protection uses body_hash. */
  timestamp: number | null;
}

export type ForgejoIssueParseResult =
  | { ok: true; facts: ForgejoIssueEventFacts }
  | { ok: false; reason: string };

export function parseForgejoIssueEvent(
  payload: unknown,
  hints?: ForgejoHeaderHints,
): ForgejoIssueParseResult {
  const root = asRecord(payload);
  const repo = asRecord(root['repository']);
  const repoOwner = asRecord(repo['owner']);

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

  const issue = asRecord(root['issue']);
  if (Object.keys(issue).length === 0) {
    return {
      ok: false,
      reason: 'The Forgejo payload carried no "issue" object, so there is nothing to act on.',
    };
  }

  const rawNumber = str(issue['number']) || str(root['number']);
  if (!/^\d+$/.test(rawNumber)) {
    return {
      ok: false,
      reason: 'The Forgejo issue payload carried no valid issue number.',
    };
  }
  const issueNumber = Number(rawNumber);
  const issueKey = `${rawRepoFullName}#${issueNumber}`;
  if (!FORGEJO_ISSUE_KEY_RE.test(issueKey)) {
    return {
      ok: false,
      reason: `"${clip(issueKey)}" is not a valid Forgejo issue key.`,
    };
  }

  const comment = asRecord(root['comment']);
  const hasComment = Object.keys(comment).length > 0;
  const headerEvent = (hints?.headerEvent ?? '').trim().toLowerCase();
  const headerEventType = (hints?.headerEventType ?? '').trim().toLowerCase();
  const baseEvent: 'issues' | 'issue_comment' =
    headerEvent === 'issue_comment' || headerEventType === 'issue_comment' || hasComment
      ? 'issue_comment'
      : 'issues';

  const action = str(root['action']).trim().toLowerCase() || (hasComment ? 'created' : 'updated');
  const event = `${baseEvent}:${action}`;

  const rawState = str(issue['state']).trim().toLowerCase();
  const state: 'open' | 'closed' | null =
    rawState === 'open' || rawState === 'closed' ? rawState : null;

  const rawLabels = Array.isArray(issue['labels']) ? (issue['labels'] as unknown[]) : [];
  const labels = rawLabels
    .map((l) => (typeof l === 'string' ? l.trim() : str(asRecord(l)['name']).trim()))
    .filter((l) => l !== '');

  const rawAssignees = Array.isArray(issue['assignees'])
    ? (issue['assignees'] as unknown[])
    : issue['assignee']
      ? [issue['assignee']]
      : [];
  const assignees = Array.from(
    new Set(
      rawAssignees.flatMap((a) => {
        const rec = asRecord(a);
        return [str(rec['login']), str(rec['username']), str(rec['full_name'])].filter(
          (s) => s.trim() !== '',
        );
      }),
    ),
  );

  const isPullRequest =
    root['is_pull'] === true ||
    (issue['pull_request'] !== null && issue['pull_request'] !== undefined);

  const repositoryUrls = Array.from(
    new Set(
      [str(repo['clone_url']), str(repo['ssh_url']), str(repo['html_url'])]
        .map((u) => u.trim())
        .filter((u) => u !== ''),
    ),
  );
  const repositoryUrl = repositoryUrls[0] ?? null;

  const sender = asRecord(root['sender']);
  const commentUser = asRecord(comment['user']);
  const actorCandidates = [
    str(sender['login']),
    str(sender['username']),
    str(sender['full_name']),
    str(sender['email']),
    str(commentUser['login']),
    str(commentUser['username']),
    str(commentUser['full_name']),
    str(commentUser['email']),
  ].filter((s) => s.trim() !== '');
  const actorNames = Array.from(new Set(actorCandidates));
  const actor =
    str(sender['full_name']) ||
    str(sender['login']) ||
    str(sender['username']) ||
    str(commentUser['full_name']) ||
    str(commentUser['login']) ||
    str(commentUser['username']) ||
    null;

  return {
    ok: true,
    facts: {
      event,
      baseEvent,
      action,
      repoFullName: rawRepoFullName,
      issueNumber,
      issueKey,
      title: str(issue['title']) || null,
      state,
      labels,
      assignees,
      isPullRequest,
      repositoryUrl,
      repositoryUrls,
      actor,
      actorNames,
      timestamp: null,
    },
  };
}

export function evaluateForgejoIssueFilter(
  filter: ForgejoIssueWebhookFilter,
  facts: ForgejoIssueEventFacts,
  activity?: JiraIssueRunActivity,
): FilterVerdict {
  if (facts.isPullRequest && filter.includePullRequestComments !== true) {
    return {
      matched: false,
      reason: `${facts.issueKey} is a pull request (PR events/comments are excluded unless enabled).`,
    };
  }

  if (nonEmpty(filter.events)) {
    const ok = filter.events.some(
      (e) => eq(e, facts.event) || eq(e, facts.baseEvent) || eq(e, facts.action),
    );
    if (!ok) {
      return {
        matched: false,
        reason: `Event ${facts.event} is not one of ${list(filter.events)}.`,
      };
    }
  }

  if (nonEmpty(filter.repositories)) {
    if (!filter.repositories.some((r) => eq(r, facts.repoFullName))) {
      return {
        matched: false,
        reason: `Repository ${facts.repoFullName} is not one of ${list(filter.repositories)}.`,
      };
    }
  }

  if (nonEmpty(filter.states)) {
    if (facts.state === null || !filter.states.includes(facts.state)) {
      return {
        matched: false,
        reason: `Issue state ${facts.state ?? '(none)'} is not one of ${list(filter.states)}.`,
      };
    }
  }

  if (nonEmpty(filter.assignees)) {
    const ok = filter.assignees.some((want) => facts.assignees.some((got) => eq(want, got)));
    if (!ok) {
      return {
        matched: false,
        reason: `Assignees ${facts.assignees.length > 0 ? list(facts.assignees) : '(unassigned)'} do not match ${list(filter.assignees)}.`,
      };
    }
  }

  if (nonEmpty(filter.labels)) {
    const has = (want: string): boolean => facts.labels.some((got) => eq(want, got));
    const all = filter.labelMode === 'all';
    const ok = all ? filter.labels.every(has) : filter.labels.some(has);
    if (!ok) {
      const need = all ? `all of ${list(filter.labels)}` : `one of ${list(filter.labels)}`;
      return {
        matched: false,
        reason: `${facts.issueKey} is labelled ${facts.labels.length > 0 ? list(facts.labels) : '(none)'}, which does not include ${need}.`,
      };
    }
  }

  // PA-197 self-echo suppression, identical semantics to `evaluateJiraFilter`.
  if (nonEmpty(filter.excludeActors)) {
    const candidates = [
      ...facts.actorNames,
      ...(facts.actor !== null ? [facts.actor] : []),
    ].filter((s) => s.trim() !== '');
    if (candidates.length > 0) {
      const hit = filter.excludeActors.some((want) =>
        candidates.some((got) => eq(want, got)),
      );
      if (hit) {
        const actorLabel = facts.actor ?? candidates[0];
        if (activity?.hasOpenDelivery) {
          return {
            matched: false,
            reason: `Actor ${actorLabel} is an agent account and a run for ${facts.issueKey} is still in progress (echo).`,
          };
        }
        const graceSeconds = filter.echoGraceSeconds ?? DEFAULT_ECHO_GRACE_SECONDS;
        if (
          graceSeconds > 0 &&
          activity !== undefined &&
          activity.lastSettledAt !== null
        ) {
          const elapsedMs = activity.now - activity.lastSettledAt;
          if (elapsedMs < graceSeconds * 1000) {
            const ageSeconds = Math.max(0, Math.round(elapsedMs / 1000));
            return {
              matched: false,
              reason: `Actor ${actorLabel} is an agent account and a run for ${facts.issueKey} settled ${ageSeconds}s ago (echo).`,
            };
          }
        }
      }
    }
  }

  return { matched: true };
}

/**
 * Determine which prompt template to use based on the Forgejo issue's labels.
 * Checks each mapped label in order against the issue's label list; if none
 * match, falls back to the wildcard (`*` / `All labels`) entry or `defaultTemplate`.
 */
export function resolvePromptTemplateByForgejoLabels(
  map: { label: string; promptTemplate: string }[],
  defaultTemplate: string,
  labels: string[],
): string {
  if (map.length === 0) return defaultTemplate;
  const labelSet = new Set(labels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  for (const entry of map) {
    const k = entry.label.trim().toLowerCase();
    if (k === '' || k === '*' || k === 'all' || k === 'all labels' || k === 'all type') continue;
    if (labelSet.has(k)) {
      return entry.promptTemplate;
    }
  }
  return resolveMappedPromptTemplate(
    map.map((e) => ({ key: e.label, promptTemplate: e.promptTemplate })),
    defaultTemplate,
    null,
  );
}

export function describeForgejoIssueFilter(filter: ForgejoIssueWebhookFilter): string {
  const parts: string[] = [];
  if (nonEmpty(filter.events)) parts.push(filter.events.join(', '));
  if (nonEmpty(filter.repositories)) parts.push(filter.repositories.join(', '));
  if (nonEmpty(filter.states)) parts.push(filter.states.join('/'));
  if (nonEmpty(filter.assignees)) parts.push(`assigned to ${filter.assignees.join(', ')}`);
  if (nonEmpty(filter.labels)) {
    parts.push(`${filter.labelMode === 'all' ? 'all labels' : 'label'} ${filter.labels.join(', ')}`);
  }
  if (nonEmpty(filter.excludeActors)) parts.push(`no echo from ${filter.excludeActors.join(', ')}`);
  return parts.length > 0 ? `Forgejo · ${parts.join(' · ')}` : 'Forgejo issue events · everything';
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
