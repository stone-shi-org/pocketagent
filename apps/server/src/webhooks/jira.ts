import type { JiraWebhookFilter } from '@pocketagent/protocol';
import {
  CUSTOM_PROVIDER_LABEL_PREFIX,
  DEFAULT_ECHO_GRACE_SECONDS,
  JIRA_ISSUE_KEY_RE,
  JIRA_SKIP_QUEUE_LABEL,
  POCKET_AGENT_LABEL_PREFIX,
  customProviderLabelSlug,
  modelLabelSlug,
  modelLabelTokens,
  pocketAgentId,
  pocketAgentLabelSlug,
} from '@pocketagent/protocol';
import { resolveMappedPromptTemplate } from './template-routing.js';

/**
 * Reading a Jira webhook payload, and deciding whether it should run.
 *
 * Both halves are pure and live here so they can be tested against real payload
 * shapes without a server, a database, or a signature. The filter in particular
 * is the difference between "an agent starts when a ticket is labelled
 * agent-ready" and "an agent starts every time anyone comments on anything".
 */

/** The facts we take from a payload. Everything else stays in the raw body. */
export interface JiraEventFacts {
  /** e.g. `jira:issue_updated`. */
  event: string;
  /** Jira's finer-grained type, e.g. `issue_generic`. Absent on some shapes. */
  eventType: string | null;
  issueKey: string;
  projectKey: string | null;
  issueType: string | null;
  summary: string | null;
  /** Display name of the issue's assignee, or `null` when unassigned. */
  assignee: string | null;
  labels: string[];
  /** Component names on the issue. Empty when none assigned. */
  components: string[];
  /** Primary component name (the first component) or `null` if none. */
  component: string | null;
  /** Field names in this event's changelog. Empty for a creation. */
  changedFields: string[];
  actor: string | null;
  /** All candidate identifiers for the actor (displayName, username, accountId, email, comment author). */
  actorNames: string[];
  /**
   * Epoch ms from *inside* the signed body, so it cannot be forged without
   * breaking the signature. Null when the payload shape omits it.
   */
  timestamp: number | null;
}

export type JiraParseResult =
  | { ok: true; facts: JiraEventFacts }
  | { ok: false; reason: string };

/**
 * Pull the facts out of a parsed payload, refusing anything unusable.
 *
 * The issue key is *validated*, not sanitized, because it is the one untrusted
 * value used structurally: it keys the per-issue conversation cache and reaches
 * the session title. A key that does not look like a key is a delivery we
 * decline rather than a string we try to make safe.
 */
export function parseJiraEvent(payload: unknown): JiraParseResult {
  const root = asRecord(payload);

  const event = str(root['webhookEvent']);
  if (event === '') return { ok: false, reason: 'The payload has no "webhookEvent" field.' };

  const issue = asRecord(root['issue']);
  const issueKey = str(issue['key']);
  if (issueKey === '') {
    return {
      ok: false,
      reason: `A ${event} payload carried no issue key, so there is nothing to act on.`,
    };
  }
  if (!JIRA_ISSUE_KEY_RE.test(issueKey)) {
    return { ok: false, reason: `"${clip(issueKey)}" is not a valid Jira issue key.` };
  }

  const fields = asRecord(issue['fields']);
  const changelogItems = Array.isArray(asRecord(root['changelog'])['items'])
    ? (asRecord(root['changelog'])['items'] as unknown[])
    : [];

  const user = asRecord(root['user']);
  const comment = asRecord(root['comment']);
  const commentAuthor = asRecord(comment['author']);
  const commentUpdateAuthor = asRecord(comment['updateAuthor']);

  const actorCandidates = [
    str(user['displayName']),
    str(user['name']),
    str(user['key']),
    str(user['emailAddress']),
    str(user['accountId']),
    str(commentAuthor['displayName']),
    str(commentAuthor['name']),
    str(commentAuthor['key']),
    str(commentAuthor['emailAddress']),
    str(commentAuthor['accountId']),
    str(commentUpdateAuthor['displayName']),
    str(commentUpdateAuthor['name']),
    str(commentUpdateAuthor['key']),
    str(commentUpdateAuthor['accountId']),
  ].filter((s) => s.trim() !== '');

  const actorNames = Array.from(new Set(actorCandidates));
  const primaryActor =
    str(user['displayName']) ||
    str(user['name']) ||
    str(commentAuthor['displayName']) ||
    str(commentAuthor['name']) ||
    null;

  const rawComponents = Array.isArray(fields['components']) ? (fields['components'] as unknown[]) : [];
  const components = rawComponents
    .map((c) => {
      if (typeof c === 'string') return c.trim();
      const rec = asRecord(c);
      return str(rec['name']).trim();
    })
    .filter((c) => c !== '');

  return {
    ok: true,
    facts: {
      event,
      eventType: str(root['issue_event_type_name']) || null,
      issueKey,
      projectKey: str(asRecord(fields['project'])['key']).toUpperCase() || null,
      issueType: str(asRecord(fields['issuetype'])['name']) || null,
      summary: str(fields['summary']) || null,
      // `fields.assignee` is `null` (not merely absent) for an unassigned
      // issue; `asRecord` turns that into `{}`, so `str(...)` naturally comes
      // back `''` and this resolves to `null` either way.
      assignee: str(asRecord(fields['assignee'])['displayName']) || null,
      labels: (Array.isArray(fields['labels']) ? fields['labels'] : [])
        .map((l) => str(l))
        .filter((l) => l !== ''),
      components,
      component: components[0] ?? null,
      changedFields: changelogItems
        .map((i) => {
          const item = asRecord(i);
          return str(item['field']) || str(item['fieldId']);
        })
        .filter((f) => f !== ''),
      actor: primaryActor,
      actorNames,
      timestamp: typeof root['timestamp'] === 'number' ? root['timestamp'] : null,
    },
  };
}

export type FilterVerdict = { matched: true } | { matched: false; reason: string };

/**
 * PA-197: recent webhook-run activity for `facts.issueKey` across every
 * webhook on this server, passed in by `WebhookService` so filter evaluation
 * stays pure and testable without a database.
 */
export interface JiraIssueRunActivity {
  /** Whether another webhook delivery for this issue is currently open (running or parked on an approval). */
  hasOpenDelivery: boolean;
  /** Epoch ms when the most recent settled run for this issue finished, or `null` if none. */
  lastSettledAt: number | null;
  /** Current wall-clock epoch ms, compared against `lastSettledAt` and `filter.echoGraceSeconds`. */
  now: number;
}

/**
 * Decide whether a delivery runs.
 *
 * Semantics, and each one is a decision rather than an accident:
 *
 * - An absent or empty category is **no constraint**. That makes an empty filter
 *   match everything, which is the footgun of the whole feature — hence the
 *   editor's warning rather than a different default here, because a filter that
 *   silently blocked everything would be worse.
 * - OR within a category, AND across categories.
 * - Names compare case-insensitively; project keys upper-cased on both sides.
 * - `changedFields` cannot match an event with no changelog, which is every
 *   creation. "Run when status changes" firing on creation is the classic
 *   surprise, so this is stated in the reason string rather than special-cased.
 * - `excludeActors` (PA-197) blocks self-echoes from shared agent accounts: an
 *   event from a listed actor is filtered only while a webhook delivery for the
 *   same issue is open or settled within `echoGraceSeconds` (default 120 s).
 *
 * Every non-match returns a reason written for a human reading the delivery
 * list. "My webhook isn't doing anything" is the only support question this
 * feature will ever generate, and this string is the answer to it.
 */
export function evaluateJiraFilter(
  filter: JiraWebhookFilter,
  facts: JiraEventFacts,
  activity?: JiraIssueRunActivity,
): FilterVerdict {
  if (nonEmpty(filter.events) && !filter.events.some((e) => eq(e, facts.event))) {
    return {
      matched: false,
      reason: `Event ${facts.event} is not one of ${list(filter.events)}.`,
    };
  }

  if (nonEmpty(filter.projectKeys)) {
    const want = filter.projectKeys.map((k) => k.toUpperCase());
    if (facts.projectKey === null || !want.includes(facts.projectKey)) {
      return {
        matched: false,
        reason: `Project ${facts.projectKey ?? '(none)'} is not one of ${list(want)}.`,
      };
    }
  }

  if (nonEmpty(filter.issueTypes)) {
    if (facts.issueType === null || !filter.issueTypes.some((t) => eq(t, facts.issueType))) {
      return {
        matched: false,
        reason: `Issue type ${facts.issueType ?? '(none)'} is not one of ${list(filter.issueTypes)}.`,
      };
    }
  }

  if (nonEmpty(filter.assignees)) {
    if (facts.assignee === null || !filter.assignees.some((a) => eq(a, facts.assignee))) {
      return {
        matched: false,
        reason: `Assignee ${facts.assignee ?? '(unassigned)'} is not one of ${list(filter.assignees)}.`,
      };
    }
  }

  if (nonEmpty(filter.changedFields)) {
    if (facts.changedFields.length === 0) {
      return {
        matched: false,
        reason: `This ${facts.event} event has no changelog, so no field change could match ${list(filter.changedFields)}.`,
      };
    }
    const hit = filter.changedFields.some((want) =>
      facts.changedFields.some((got) => eq(want, got)),
    );
    if (!hit) {
      return {
        matched: false,
        reason: `Changed ${list(facts.changedFields)}, not ${list(filter.changedFields)}.`,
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

  // PA-197: self-echo suppression for shared agent accounts. Checked last on
  // purpose: every check above asks "does this qualify" (keeping `labels` such
  // as `agent-ready` intact as the fail-safe), and this asks whether a listed
  // agent account's event is an echo of an open or recently settled webhook
  // run on the same issue.
  if (nonEmpty(filter.excludeActors)) {
    const candidates = [
      ...(Array.isArray(facts.actorNames) ? facts.actorNames : []),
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

export type ProjectRouteVerdict = { matched: true; cwd: string } | { matched: false; reason: string };

/**
 * Decide which directory a delivery runs in.
 *
 * An empty map means "no routing configured": every delivery keeps running in
 * `defaultCwd`, which is what every webhook did before this feature existed.
 * A non-empty map changes what an unrouted project means — it is no longer
 * "fall back to the default", it is "nobody configured this project yet", and
 * silently running it in the wrong checkout is worse than declining and
 * saying so. That is the same reasoning `evaluateJiraFilter` uses for every
 * other field: an unmatched thing is filtered, not guessed at.
 *
 * Case-insensitive, like `filter.projectKeys` — Jira project keys are
 * conventionally upper-case but nothing enforces that on the way in here.
 */
export function resolveProjectRoute(
  map: { projectKey: string; cwd: string }[],
  defaultCwd: string,
  projectKey: string | null,
): ProjectRouteVerdict {
  if (map.length === 0) return { matched: true, cwd: defaultCwd };
  const hit = projectKey === null ? undefined : map.find((e) => eq(e.projectKey, projectKey));
  if (hit === undefined) {
    const mapped = list(map.map((e) => e.projectKey.toUpperCase()));
    return {
      matched: false,
      reason: `Project ${projectKey ?? '(none)'} has no directory mapping (mapped: ${mapped}).`,
    };
  }
  return { matched: true, cwd: hit.cwd };
}

/**
 * Determine which prompt template to use based on the issue type.
 *
 * A thin adapter over `resolveMappedPromptTemplate`, which is now the shared
 * implementation (Bamboo's `resolvePromptTemplateByBuildState` is the other
 * adapter) — the algorithm never depended on the field being called
 * "issueType", only on the map/wildcard/default shape.
 */
export function resolvePromptTemplate(
  map: { issueType: string; promptTemplate: string }[],
  defaultTemplate: string,
  issueType: string | null,
): string {
  return resolveMappedPromptTemplate(
    map.map((e) => ({ key: e.issueType, promptTemplate: e.promptTemplate })),
    defaultTemplate,
    issueType,
  );
}

/**
 * Sanitize a Jira component name so it is safe to use in a git branch name (e.g. `feature/XXXX`).
 *
 * Rules:
 * - Replaces any character that isn't alphanumeric, `-`, `_`, or `.` with `-`
 * - Collapses consecutive dashes/dots
 * - Strips leading/trailing dashes and dots
 * - Trims length to 64 chars
 */
export function sanitizeBranchSegment(raw: string): string {
  const sanitized = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/[-_.]+/g, (match) => (match.includes('-') ? '-' : (match[0] ?? '-')))
    .replace(/^[-_.]+|[-_.]+$/g, '');
  return sanitized.slice(0, 64);
}

/**
 * Given a Jira component name (or list of component names), construct the branch name
 * formatted as `feature/XXXX` where XXXX is the component name.
 * Returns `null` if no valid component is present.
 */
export function resolveComponentBranchName(component: string | null | undefined): string | null {
  if (!component) return null;
  const clean = sanitizeBranchSegment(component);
  if (!clean) return null;
  return `feature/${clean}`;
}

/**
 * Extract agent and model overrides from Jira issue labels.
 *
 * Supported label formats:
 * - Agent: `agent:<agent-id>` or `agent-<agent-id>` (e.g. `agent:claude`, `agent:agy`, `agent-codex`)
 * - Pocket Agent: `agent:pocket-<slug-of-agent-name>` (e.g. `agent:pocket-release-notes`)
 * - Custom Claude provider: a plain slug of the provider's name
 *   (e.g. `agent:claude-code-deepseek` for a provider named "Claude Code
 *   (DeepSeek)"), or the same slug prefixed with `custom-`
 *   (`agent:custom-claude-code-deepseek`) if it would otherwise collide with
 *   a coding agent's literal id.
 * - Model: `model:<model-name>` or `model-<model-name>` (e.g. `model:Sonnet`, `model:opus`, `model:pro`, `model-flash`)
 *
 * If multiple matching labels are present, the last non-empty one takes precedence.
 *
 * PA-10 ("The Jira tag should support pocket agent too") added the Pocket
 * Agent form. It names an agent by a **slug of its display name**, not by its
 * id, for two reasons: the id is a uuid nobody can type into a label, and the
 * regex below stops at the second separator, so the `pocket:<uuid>` wire form
 * could not survive a label anyway. Resolution is against the live list passed
 * in, so renaming a Pocket Agent changes which label matches it — the same
 * trade-off every other free-text field in a Jira filter already makes
 * (`assignees`, `labels`, `issueTypes` all compare names, because a webhook
 * filter has no Jira credentials to resolve a name to an id).
 *
 * The custom-provider form originally *required* the `custom-` prefix, for
 * two reasons that still justify keeping it as an option: a provider's wire
 * id (`custom-claude:<slug>-<hex>`) both contains a `:` — which the agent
 * regex below cannot capture — and ends in a random hex suffix nobody can
 * type, so the slug has to be resolved against the provider's *name* instead,
 * and a mandatory prefix made that namespace unambiguous by construction.
 * In practice the prefix bought disambiguation nobody needed twice over: a
 * provider's own display name is already required (see
 * `CustomClaudeProviderStore.assertNameNotReserved`) not to collide with a
 * coding agent id or with either reserved prefix, so the plain-name fallback
 * below is checked only after every literal coding agent id and the
 * `pocket-`/`custom-` namespaces have already missed — it can fill in a slug
 * nothing else claimed, but it can never shadow one that something else does.
 * `CUSTOM_PROVIDER_LABEL_PREFIX` remains available for anyone who typed it
 * into an existing label or filter before this change, or who would rather be
 * explicit.
 *
 * An unrecognised agent label is **ignored**, leaving the webhook's configured
 * agent in place, rather than failing the delivery. That is the pre-existing
 * behaviour for coding agents and it is the right one here too: a typo'd label
 * on a ticket should not silently stop work the operator did configure.
 */
export interface AvailableModel {
  value: string;
  displayName?: string;
  resolvedModel?: string;
}

/**
 * Extract a numeric version score for sorting / preference in fuzzy model matches.
 * E.g. "gemini-3.8-flash" -> 3800, "gemini-2.5-flash" -> 2500, "claude-sonnet-5" -> 5000.
 */
function extractModelVersion(model: AvailableModel): number {
  const text = `${model.value} ${model.displayName ?? ''} ${model.resolvedModel ?? ''}`;
  const match = /(\d+(?:\.\d+)*)/.exec(text);
  if (match && match[1]) {
    const parts = match[1].split('.').map((p) => parseFloat(p) || 0);
    let score = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? 0;
      score += part * Math.pow(1000, 3 - i);
    }
    return score;
  }
  return 0;
}

/**
 * Resolve a model candidate string from a Jira label (e.g. "Sonnet", "gemini-flash",
 * "gpt-oss-120b-medium", "model-gpt-oss") against a list of available models using a 4-tier match:
 *
 * 1. Exact wire ID (`value`) or `resolvedModel` match (case-insensitive)
 * 2. Exact slug match against `modelLabelSlug(value)`, `displayName`, or `resolvedModel`
 * 3. Fuzzy / "main part" token match: all candidate tokens must be present in the model's tokens.
 *    Ties broken by:
 *    - Matching the agent's current `defaultModel` (if present and matches)
 *    - Highest version number extracted from model string
 *    - First in catalog order
 * 4. Fallback: candidate string verbatim
 */
export function resolveModelOverride(
  candidate: string,
  availableModels?: readonly AvailableModel[],
  defaultModel?: string | null,
): string {
  const trimmed = candidate.trim();
  if (!trimmed) return trimmed;
  if (!availableModels || availableModels.length === 0) return trimmed;

  const candidateLower = trimmed.toLowerCase();

  // Tier 1: Exact wire ID / resolvedModel match (case-insensitive)
  const tier1 = availableModels.find(
    (m) =>
      m.value.toLowerCase() === candidateLower ||
      (m.resolvedModel !== undefined && m.resolvedModel.toLowerCase() === candidateLower),
  );
  if (tier1) return tier1.value;

  // Tier 2: Exact slug match
  const candidateSlug = modelLabelSlug(trimmed);
  if (candidateSlug) {
    const tier2 = availableModels.find(
      (m) =>
        modelLabelSlug(m.value) === candidateSlug ||
        (m.resolvedModel !== undefined && modelLabelSlug(m.resolvedModel) === candidateSlug) ||
        (m.displayName !== undefined && modelLabelSlug(m.displayName) === candidateSlug),
    );
    if (tier2) return tier2.value;
  }

  // Tier 3: Fuzzy / main part token match
  const candidateTokens = modelLabelTokens(trimmed);
  if (candidateTokens.length > 0) {
    const matches: AvailableModel[] = [];
    for (const model of availableModels) {
      const modelTokens = new Set([
        ...modelLabelTokens(model.value),
        ...(model.displayName ? modelLabelTokens(model.displayName) : []),
        ...(model.resolvedModel ? modelLabelTokens(model.resolvedModel) : []),
      ]);
      const allTokensMatch = candidateTokens.every((token) =>
        modelTokens.has(token) || Array.from(modelTokens).some((mt) => mt.includes(token)),
      );
      if (allTokensMatch) {
        matches.push(model);
      }
    }

    if (matches.length > 0) {
      // 1. If defaultModel matches, prefer it
      if (defaultModel) {
        const defMatch = matches.find(
          (m) =>
            m.value.toLowerCase() === defaultModel.toLowerCase() ||
            (m.resolvedModel !== undefined &&
              m.resolvedModel.toLowerCase() === defaultModel.toLowerCase()),
        );
        if (defMatch) return defMatch.value;
      }
      // 2. Highest version preference (stable sort fallback)
      matches.sort((a, b) => extractModelVersion(b) - extractModelVersion(a));
      const first = matches[0];
      if (first) return first.value;
    }
  }

  // Tier 4: Fallback passthrough
  return trimmed;
}

export function resolveLabelOverrides(
  labels: string[],
  availableAgentIds?: string[],
  /**
   * The Pocket Agents a `pocket-<slug>` label may name. Omitted means "no
   * Pocket Agents are selectable here", which is how every caller that predates
   * PA-10 keeps behaving exactly as before.
   */
  pocketAgents?: readonly { id: string; name: string }[],
  /**
   * Available models for the effective agent (coding agent cached catalog or
   * planner models). When provided, `model:<name>` labels resolve via exact wire ID,
   * slug matching, and fuzzy ("main part") token matching.
   */
  availableModels?: readonly AvailableModel[],
  defaultModel?: string | null,
  /**
   * The custom Claude providers a `custom-<slug>` label may name. `id` here is
   * the provider's full agent id (`custom-claude:<slug>-<hex>`, what
   * `CustomClaudeProviderStore.list()` already returns) — unlike `pocketAgents`
   * above, no further wrapping is needed before it is assigned to
   * `result.agent`. Omitted means "no custom providers are selectable here",
   * matching every caller's pre-existing behaviour. Appended last, rather than
   * grouped next to `pocketAgents`, so every pre-existing positional call
   * (tests included) keeps meaning what it already meant.
   */
  customProviders?: readonly { id: string; name: string }[],
): { agent?: string; model?: string } {
  const result: { agent?: string; model?: string } = {};

  for (const raw of labels) {
    const label = raw.trim();
    const agentMatch = /^agent[:-]([a-zA-Z0-9_-]+)$/i.exec(label);
    if (agentMatch && agentMatch[1]) {
      const candidate = agentMatch[1].trim().toLowerCase();
      // Checked before the coding-agent list, so a coding agent literally
      // called `pocket-…` or `custom-…` could not shadow either namespace. No
      // registry id looks like that today; relying on that rather than
      // asserting it is how the ambiguity would eventually appear.
      if (candidate.startsWith(POCKET_AGENT_LABEL_PREFIX)) {
        const slug = candidate.slice(POCKET_AGENT_LABEL_PREFIX.length);
        const match = (pocketAgents ?? []).find((a) => pocketAgentLabelSlug(a.name) === slug);
        if (match) {
          result.agent = pocketAgentId(match.id);
        }
      } else if (candidate.startsWith(CUSTOM_PROVIDER_LABEL_PREFIX)) {
        const slug = candidate.slice(CUSTOM_PROVIDER_LABEL_PREFIX.length);
        const match = (customProviders ?? []).find(
          (p) => customProviderLabelSlug(p.name) === slug,
        );
        if (match) {
          result.agent = match.id;
        }
      } else if (!availableAgentIds || availableAgentIds.includes(candidate)) {
        // A literal coding-agent id always wins over a custom provider's
        // plain name below. `CustomClaudeProviderStore` refuses to create a
        // provider whose slug collides with one of these in the first place,
        // but this ordering is the actual tie-break, and it is what keeps the
        // `custom-` prefix branch above optional rather than load-bearing.
        result.agent = candidate;
      } else {
        // Unprefixed fallback: match a custom Claude provider by a plain slug
        // of its name, so `agent:claude-code-local` works without also
        // requiring `agent:custom-claude-code-local`. Only reached once the
        // Pocket Agent prefix, the `custom-` prefix, and every literal coding
        // agent id have already missed, so this can never shadow a coding
        // agent's id — only ever fill in where nothing else claimed the
        // label.
        const match = (customProviders ?? []).find(
          (p) => customProviderLabelSlug(p.name) === candidate,
        );
        if (match) {
          result.agent = match.id;
        }
      }
    }

    const modelMatch = /^model[:-](.+)$/i.exec(label);
    if (modelMatch && modelMatch[1]) {
      const candidate = modelMatch[1].trim();
      if (candidate !== '') {
        result.model = resolveModelOverride(candidate, availableModels, defaultModel);
      }
    }
  }

  return result;
}

/**
 * PA-39: whether the issue carries the bare `skip-queue` label.
 *
 * Case-insensitive and trimmed, like every other label/name comparison in
 * this file (`eq()`), but an *exact* match rather than a prefix — unlike
 * `agent:`/`model:`, `skip-queue` carries no value after a separator, so
 * there is nothing to extract and no reason to use a regex here.
 */
export function hasSkipQueueLabel(labels: string[]): boolean {
  return labels.some((l) => l.trim().toLowerCase() === JIRA_SKIP_QUEUE_LABEL);
}

/** A one-line description of what a filter accepts, for the home-screen row. */
export function describeJiraFilter(filter: JiraWebhookFilter): string {
  const parts: string[] = [];
  if (nonEmpty(filter.events)) {
    parts.push(filter.events.map((e) => e.replace(/^jira:/, '')).join(', '));
  }
  if (nonEmpty(filter.projectKeys)) parts.push(filter.projectKeys.map((k) => k.toUpperCase()).join(', '));
  if (nonEmpty(filter.issueTypes)) parts.push(filter.issueTypes.join(', '));
  if (nonEmpty(filter.assignees)) parts.push(`assigned to ${filter.assignees.join(', ')}`);
  if (nonEmpty(filter.labels)) {
    parts.push(`${filter.labelMode === 'all' ? 'all labels' : 'label'} ${filter.labels.join(', ')}`);
  }
  if (nonEmpty(filter.changedFields)) parts.push(`${filter.changedFields.join('/')} changed`);
  if (nonEmpty(filter.excludeActors)) parts.push(`no echo from ${filter.excludeActors.join(', ')}`);
  return parts.length > 0 ? `Jira · ${parts.join(' · ')}` : 'Jira issue events · everything';
}

function nonEmpty(v: string[] | undefined): v is string[] {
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
