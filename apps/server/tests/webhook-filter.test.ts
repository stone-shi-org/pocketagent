import { describe, expect, it } from 'vitest';
import type { JiraEventFacts } from '../src/webhooks/jira.js';
import {
  describeJiraFilter,
  evaluateJiraFilter,
  hasSkipQueueLabel,
  parseJiraEvent,
  resolveComponentBranchName,
  resolveLabelOverrides,
  resolveModelOverride,
  resolveProjectRoute,
  resolvePromptTemplate,
  sanitizeBranchSegment,
} from '../src/webhooks/jira.js';

/**
 * The filter decides whether an outside event starts an agent on this machine,
 * so it is worth testing exhaustively — and it is pure, so it is cheap to.
 *
 * Two behaviours here are surprising enough that they are pinned deliberately
 * rather than left to be discovered: an empty filter matches *everything*, and
 * a `changedFields` filter can never match an issue creation.
 */

const facts = (over: Partial<JiraEventFacts> = {}): JiraEventFacts => {
  const actor = over.actor !== undefined ? over.actor : 'Ada';
  const actorNames =
    over.actorNames !== undefined ? over.actorNames : actor ? [actor] : [];
  return {
    event: 'jira:issue_updated',
    eventType: 'issue_generic',
    issueKey: 'PA-1',
    projectKey: 'PA',
    issueType: 'Bug',
    assignee: 'Grace Hopper',
    labels: ['agent-ready'],
    components: ['Frontend'],
    component: 'Frontend',
    changedFields: ['status'],
    actor,
    actorNames,
    timestamp: 1_756_000_000_000,
    ...over,
  };
};

describe('parseJiraEvent', () => {
  it('extracts the facts a filter needs', () => {
    const r = parseJiraEvent({
      webhookEvent: 'jira:issue_updated',
      issue_event_type_name: 'issue_generic',
      timestamp: 123,
      user: { displayName: 'Ada Lovelace', name: 'ada', emailAddress: 'ada@example.com' },
      comment: { author: { displayName: 'Ada Lovelace', name: 'ada' } },
      issue: {
        key: 'PA-42',
        fields: {
          project: { key: 'pa' },
          issuetype: { name: 'Bug' },
          summary: 'Login fails on Safari',
          assignee: { displayName: 'Grace Hopper' },
          labels: ['x', 'y'],
          components: [{ name: 'Auth' }, { name: 'Billing' }],
        },
      },
      changelog: { items: [{ field: 'status' }, { fieldId: 'assignee' }] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.facts.issueKey).toBe('PA-42');
    expect(r.facts.projectKey).toBe('PA'); // upper-cased
    expect(r.facts.summary).toBe('Login fails on Safari');
    expect(r.facts.assignee).toBe('Grace Hopper');
    expect(r.facts.components).toEqual(['Auth', 'Billing']);
    expect(r.facts.component).toBe('Auth');
    expect(r.facts.changedFields).toEqual(['status', 'assignee']);
    expect(r.facts.actor).toBe('Ada Lovelace');
    expect(r.facts.actorNames).toContain('Ada Lovelace');
    expect(r.facts.actorNames).toContain('ada');
    expect(r.facts.actorNames).toContain('ada@example.com');
    expect(r.facts.timestamp).toBe(123);
  });

  it('reports an unassigned issue as null, not empty string', () => {
    // `fields.assignee` is `null` for an unassigned issue — Jira does not omit
    // the key. Treating that as a wildcard-matching '' would let an assignee
    // filter accidentally match "nobody".
    const r = parseJiraEvent({
      webhookEvent: 'jira:issue_created',
      issue: { key: 'PA-1', fields: { assignee: null } },
    });
    expect(r.ok && r.facts.assignee).toBe(null);
  });

  it('refuses a payload with no event', () => {
    const r = parseJiraEvent({ issue: { key: 'PA-1' } });
    expect(r).toMatchObject({ ok: false });
  });

  it('refuses an event with no issue key', () => {
    const r = parseJiraEvent({ webhookEvent: 'jira:issue_updated', issue: {} });
    expect(r).toMatchObject({ ok: false });
    if (r.ok) return;
    expect(r.reason).toMatch(/no issue key/i);
  });

  it('refuses an issue key that is not shaped like one', () => {
    // The key is the one untrusted value used structurally — it keys the
    // per-issue cache and reaches a session title — so it is validated rather
    // than sanitized.
    for (const key of ['../etc/passwd', 'PA 1', 'pa-1', '$(whoami)', 'PA-']) {
      const r = parseJiraEvent({ webhookEvent: 'e', issue: { key } });
      expect(r, key).toMatchObject({ ok: false });
    }
  });

  it('accepts a normal key', () => {
    for (const key of ['PA-1', 'ENG-12345', 'A1B2-9']) {
      expect(parseJiraEvent({ webhookEvent: 'e', issue: { key } }), key).toMatchObject({
        ok: true,
      });
    }
  });

  it('reports an absent timestamp as null rather than 0', () => {
    // 0 would be treated as an epoch-1970 timestamp and fail the freshness check.
    const r = parseJiraEvent({ webhookEvent: 'e', issue: { key: 'PA-1' } });
    expect(r.ok && r.facts.timestamp).toBe(null);
  });
});

describe('evaluateJiraFilter', () => {
  it('matches everything when empty — the documented footgun', () => {
    expect(evaluateJiraFilter({}, facts())).toEqual({ matched: true });
    expect(evaluateJiraFilter({ events: [], labels: [] }, facts())).toEqual({ matched: true });
  });

  it('gates on event', () => {
    expect(evaluateJiraFilter({ events: ['jira:issue_updated'] }, facts()).matched).toBe(true);
    const no = evaluateJiraFilter({ events: ['jira:issue_created'] }, facts());
    expect(no.matched).toBe(false);
    expect(no.matched === false && no.reason).toMatch(/jira:issue_updated is not one of/);
  });

  it('gates on project key, case-insensitively', () => {
    expect(evaluateJiraFilter({ projectKeys: ['pa'] }, facts()).matched).toBe(true);
    expect(evaluateJiraFilter({ projectKeys: ['ENG'] }, facts()).matched).toBe(false);
  });

  it('gates on issue type, case-insensitively', () => {
    expect(evaluateJiraFilter({ issueTypes: ['bug'] }, facts()).matched).toBe(true);
    expect(evaluateJiraFilter({ issueTypes: ['Task'] }, facts()).matched).toBe(false);
    expect(
      evaluateJiraFilter({ issueTypes: ['New Feature'] }, facts({ issueType: 'New Feature' }))
        .matched,
    ).toBe(true);
    expect(
      evaluateJiraFilter({ issueTypes: ['new feature'] }, facts({ issueType: 'New Feature' }))
        .matched,
    ).toBe(true);
    expect(
      evaluateJiraFilter({ issueTypes: ['Bug', 'New Feature'] }, facts({ issueType: 'new feature' }))
        .matched,
    ).toBe(true);
  });

  it('gates on assignee, case-insensitively', () => {
    expect(evaluateJiraFilter({ assignees: ['grace hopper'] }, facts()).matched).toBe(true);
    expect(evaluateJiraFilter({ assignees: ['Ada Lovelace'] }, facts()).matched).toBe(false);
  });

  it('never matches an unassigned issue against a non-empty assignee list', () => {
    const no = evaluateJiraFilter({ assignees: ['Grace Hopper'] }, facts({ assignee: null }));
    expect(no.matched).toBe(false);
    expect(no.matched === false && no.reason).toMatch(/\(unassigned\)/);
  });

  it('blocks a listed agent actor while a delivery for the issue is open (PA-197)', () => {
    const bot = facts({ actor: 'Agent Bot', actorNames: ['Agent Bot', 'agent-username', 'bot@example.com'] });
    const open = { hasOpenDelivery: true, lastSettledAt: null, now: 1_000_000 };
    const no = evaluateJiraFilter({ excludeActors: ['agent bot'] }, bot, open);
    expect(no.matched).toBe(false);
    expect(no.matched === false && no.reason).toBe(
      'Actor Agent Bot is an agent account and a run for PA-1 is still in progress (echo).',
    );
    // Also matches by username/identifier
    const noByUsername = evaluateJiraFilter({ excludeActors: ['agent-username'] }, bot, open);
    expect(noByUsername.matched).toBe(false);
    // A human actor is unaffected even while a run is open.
    expect(evaluateJiraFilter({ excludeActors: ['agent bot'] }, facts(), open).matched).toBe(true);
  });

  it('blocks a listed agent actor within the echo grace period and lets it pass after (PA-197)', () => {
    const bot = facts({ actor: 'Agent Bot', actorNames: ['Agent Bot'] });
    const now = 1_000_000;
    // Within default 120s grace period (40s ago) -> filtered as echo.
    const withinDefault = evaluateJiraFilter(
      { excludeActors: ['Agent Bot'] },
      bot,
      { hasOpenDelivery: false, lastSettledAt: now - 40_000, now },
    );
    expect(withinDefault.matched).toBe(false);
    expect(withinDefault.matched === false && withinDefault.reason).toBe(
      'Actor Agent Bot is an agent account and a run for PA-1 settled 40s ago (echo).',
    );

    // At or past default 120s grace period -> passes.
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'] },
        bot,
        { hasOpenDelivery: false, lastSettledAt: now - 120_000, now },
      ).matched,
    ).toBe(true);

    // No prior run on this issue (or omitted activity) -> passes.
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'] },
        bot,
        { hasOpenDelivery: false, lastSettledAt: null, now },
      ).matched,
    ).toBe(true);
    expect(evaluateJiraFilter({ excludeActors: ['Agent Bot'] }, bot).matched).toBe(true);

    // Custom echoGraceSeconds overrides the 120s default.
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'], echoGraceSeconds: 30 },
        bot,
        { hasOpenDelivery: false, lastSettledAt: now - 20_000, now },
      ).matched,
    ).toBe(false);
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'], echoGraceSeconds: 30 },
        bot,
        { hasOpenDelivery: false, lastSettledAt: now - 30_000, now },
      ).matched,
    ).toBe(true);

    // echoGraceSeconds: 0 disables post-settle grace while still blocking open runs.
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'], echoGraceSeconds: 0 },
        bot,
        { hasOpenDelivery: false, lastSettledAt: now - 1_000, now },
      ).matched,
    ).toBe(true);
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'], echoGraceSeconds: 0 },
        bot,
        { hasOpenDelivery: true, lastSettledAt: null, now },
      ).matched,
    ).toBe(false);

    // Human actor within grace period is unaffected.
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'] },
        facts(),
        { hasOpenDelivery: false, lastSettledAt: now - 10_000, now },
      ).matched,
    ).toBe(true);
  });

  it('never treats a null actor as an agent actor — nothing to compare against', () => {
    expect(
      evaluateJiraFilter(
        { excludeActors: ['Agent Bot'] },
        facts({ actor: null, actorNames: [] }),
        { hasOpenDelivery: true, lastSettledAt: null, now: 1_000_000 },
      ).matched,
    ).toBe(true);
  });

  it('excludeActors combines with allow-lists: label fail-safe applies when echo window has passed', () => {
    const bot = facts({ actor: 'Agent Bot', issueType: 'Bug', labels: [] });
    const now = 1_000_000;
    const missingLabel = evaluateJiraFilter(
      { issueTypes: ['Bug'], labels: ['agent-ready'], excludeActors: ['Agent Bot'] },
      bot,
      { hasOpenDelivery: false, lastSettledAt: now - 300_000, now },
    );
    expect(missingLabel.matched).toBe(false);
    expect(missingLabel.matched === false && missingLabel.reason).toMatch(/agent-ready/);

    // With the label present, still blocked while a delivery is open.
    const withLabel = facts({ actor: 'Agent Bot', issueType: 'Bug', labels: ['agent-ready'] });
    const echo = evaluateJiraFilter(
      { issueTypes: ['Bug'], labels: ['agent-ready'], excludeActors: ['Agent Bot'] },
      withLabel,
      { hasOpenDelivery: true, lastSettledAt: null, now },
    );
    expect(echo.matched).toBe(false);
    expect(echo.matched === false && echo.reason).toMatch(/\(echo\)/);
  });

  it('gates on a changed field', () => {
    expect(evaluateJiraFilter({ changedFields: ['status'] }, facts()).matched).toBe(true);
    const no = evaluateJiraFilter({ changedFields: ['assignee'] }, facts());
    expect(no.matched).toBe(false);
    expect(no.matched === false && no.reason).toMatch(/Changed "status", not "assignee"/);
  });

  it('never matches a changed-field filter on a creation, and says why', () => {
    // The classic surprise: "run when status changes" also firing on creation.
    const created = facts({ event: 'jira:issue_created', changedFields: [] });
    const no = evaluateJiraFilter({ changedFields: ['status'] }, created);
    expect(no.matched).toBe(false);
    expect(no.matched === false && no.reason).toMatch(/has no changelog/);
  });

  it('gates on labels with any-mode by default', () => {
    expect(evaluateJiraFilter({ labels: ['agent-ready', 'other'] }, facts()).matched).toBe(true);
    expect(evaluateJiraFilter({ labels: ['nope'] }, facts()).matched).toBe(false);
  });

  it('requires every label in all-mode', () => {
    const f = { labels: ['agent-ready', 'backend'], labelMode: 'all' as const };
    expect(evaluateJiraFilter(f, facts()).matched).toBe(false);
    expect(evaluateJiraFilter(f, facts({ labels: ['agent-ready', 'backend'] })).matched).toBe(true);
  });

  it('reports an unlabelled issue readably', () => {
    const no = evaluateJiraFilter({ labels: ['agent-ready'] }, facts({ labels: [] }));
    expect(no.matched === false && no.reason).toMatch(/labelled \(none\)/);
  });

  it('ANDs across categories', () => {
    const f = { projectKeys: ['PA'], issueTypes: ['Task'] };
    // Project matches, type does not — so the whole filter does not.
    expect(evaluateJiraFilter(f, facts()).matched).toBe(false);
  });

  it('treats a missing fact as a non-match rather than a wildcard', () => {
    expect(evaluateJiraFilter({ projectKeys: ['PA'] }, facts({ projectKey: null })).matched).toBe(
      false,
    );
    expect(evaluateJiraFilter({ issueTypes: ['Bug'] }, facts({ issueType: null })).matched).toBe(
      false,
    );
  });

  it('always explains a non-match', () => {
    const cases = [
      { events: ['x'] },
      { projectKeys: ['X'] },
      { issueTypes: ['X'] },
      { assignees: ['Nobody'] },
      { changedFields: ['x'] },
      { labels: ['x'] },
      { excludeActors: ['Ada'] },
    ];
    const open = { hasOpenDelivery: true, lastSettledAt: null, now: 1_000_000 };
    for (const f of cases) {
      const v = evaluateJiraFilter(f, facts(), open);
      expect(v.matched).toBe(false);
      expect(v.matched === false && v.reason.length, JSON.stringify(f)).toBeGreaterThan(10);
    }
  });
});

describe('resolveProjectRoute', () => {
  it('always matches the default cwd when the map is empty — full backward compatibility', () => {
    expect(resolveProjectRoute([], '/repo/default', 'PA')).toEqual({
      matched: true,
      cwd: '/repo/default',
    });
    expect(resolveProjectRoute([], '/repo/default', null)).toEqual({
      matched: true,
      cwd: '/repo/default',
    });
  });

  it('matches a mapped project case-insensitively', () => {
    const map = [{ projectKey: 'ENG', cwd: '/repo/eng' }];
    expect(resolveProjectRoute(map, '/repo/default', 'eng')).toEqual({
      matched: true,
      cwd: '/repo/eng',
    });
    expect(resolveProjectRoute(map, '/repo/default', 'ENG')).toEqual({
      matched: true,
      cwd: '/repo/eng',
    });
  });

  it('filters a project not in a non-empty map, rather than falling back to the default', () => {
    const map = [{ projectKey: 'ENG', cwd: '/repo/eng' }];
    const v = resolveProjectRoute(map, '/repo/default', 'PLAT');
    expect(v.matched).toBe(false);
    expect(v.matched === false && v.reason).toMatch(/PLAT/);
    expect(v.matched === false && v.reason).toMatch(/ENG/);
  });

  it('filters a null project key against a non-empty map', () => {
    const v = resolveProjectRoute([{ projectKey: 'ENG', cwd: '/repo/eng' }], '/repo/default', null);
    expect(v.matched).toBe(false);
  });
});

describe('describeJiraFilter', () => {
  it('says so when nothing is filtered', () => {
    expect(describeJiraFilter({})).toMatch(/everything/);
  });

  it('composes a one-line summary for the home screen', () => {
    const label = describeJiraFilter({
      events: ['jira:issue_created'],
      projectKeys: ['pa'],
      assignees: ['Grace Hopper'],
      labels: ['agent-ready'],
      excludeActors: ['Agent Bot'],
    });
    expect(label).toContain('issue_created');
    expect(label).toContain('PA');
    expect(label).toContain('Grace Hopper');
    expect(label).toContain('agent-ready');
    expect(label).toContain('no echo from Agent Bot');
  });
});

describe('resolvePromptTemplate', () => {
  it('falls back to default prompt template when map is empty', () => {
    expect(resolvePromptTemplate([], 'Default Template', 'Bug')).toBe('Default Template');
    expect(resolvePromptTemplate([], 'Default Template', null)).toBe('Default Template');
  });

  it('matches specific issue type case-insensitively', () => {
    const map = [
      { issueType: 'Bug', promptTemplate: 'Bug Template' },
      { issueType: 'Story', promptTemplate: 'Story Template' },
      { issueType: 'All type', promptTemplate: 'All Type Fallback' },
    ];
    expect(resolvePromptTemplate(map, 'Default Template', 'bug')).toBe('Bug Template');
    expect(resolvePromptTemplate(map, 'Default Template', 'BUG')).toBe('Bug Template');
    expect(resolvePromptTemplate(map, 'Default Template', 'Story')).toBe('Story Template');
  });

  it('falls back to "All type" / "*" rule when specific issue type does not match', () => {
    const map = [
      { issueType: 'Bug', promptTemplate: 'Bug Template' },
      { issueType: 'All type', promptTemplate: 'All Type Fallback' },
    ];
    expect(resolvePromptTemplate(map, 'Default Template', 'Task')).toBe('All Type Fallback');
    expect(resolvePromptTemplate(map, 'Default Template', null)).toBe('All Type Fallback');
  });

  it('falls back to default template when neither specific type nor "All type" is mapped', () => {
    const map = [{ issueType: 'Bug', promptTemplate: 'Bug Template' }];
    expect(resolvePromptTemplate(map, 'Default Template', 'Task')).toBe('Default Template');
  });
});

describe('resolveLabelOverrides', () => {
  it('extracts agent and model from labels using colon and hyphen formats', () => {
    const available = ['claude', 'agy', 'codex', 'opencode', 'pi'];
    expect(
      resolveLabelOverrides(['agent:claude', 'model:Sonnet'], available),
    ).toEqual({ agent: 'claude', model: 'Sonnet' });

    expect(
      resolveLabelOverrides(['agent-agy', 'model-opus'], available),
    ).toEqual({ agent: 'agy', model: 'opus' });

    expect(
      resolveLabelOverrides(['agent:CODEX', 'model:gpt-4o'], available),
    ).toEqual({ agent: 'codex', model: 'gpt-4o' });
  });

  it('ignores unrecognized agents when availableAgentIds is provided', () => {
    const available = ['claude', 'agy'];
    expect(
      resolveLabelOverrides(['agent:unknown-agent', 'model:flash'], available),
    ).toEqual({ model: 'flash' });
  });

  it('allows any agent when availableAgentIds is omitted', () => {
    expect(
      resolveLabelOverrides(['agent:my-agent', 'model:pro']),
    ).toEqual({ agent: 'my-agent', model: 'pro' });
  });

  it('resolves a custom Claude provider by a slug of its display name', () => {
    const customProviders = [
      { id: 'custom-claude:claude-code-deepseek-a1b2', name: 'Claude Code (DeepSeek)' },
      { id: 'custom-claude:gateway-9f3e', name: 'Internal Gateway' },
    ];

    expect(
      resolveLabelOverrides(
        ['agent:custom-claude-code-deepseek'],
        ['claude'],
        undefined,
        undefined,
        undefined,
        customProviders,
      ),
    ).toEqual({ agent: 'custom-claude:claude-code-deepseek-a1b2' });

    // Hyphen separator form works too, same as the coding-agent and Pocket
    // Agent forms.
    expect(
      resolveLabelOverrides(
        ['agent-custom-claude-code-deepseek'],
        ['claude'],
        undefined,
        undefined,
        undefined,
        customProviders,
      ),
    ).toEqual({ agent: 'custom-claude:claude-code-deepseek-a1b2' });
  });

  it('ignores a custom-provider label naming no known provider', () => {
    expect(
      resolveLabelOverrides(['agent:custom-nonexistent'], ['claude'], undefined, undefined, undefined, []),
    ).toEqual({});
  });

  it('does not resolve a custom-provider label when no custom providers are passed', () => {
    // Same "omitted means unavailable here" rule the Pocket Agent form uses:
    // the reserved `custom-` prefix still swallows the label rather than
    // falling through to a literal agent id, but with no list to match
    // against nothing is selected either.
    expect(resolveLabelOverrides(['agent:custom-claude-code-deepseek'], ['claude'])).toEqual({});
  });

  it('resolves a custom Claude provider by its plain, unprefixed name (TES-7)', () => {
    // The bug this covers: a webhook configured with `agent: agy` and a Jira
    // ticket labelled `agent:claude-code-local` — the provider's plain
    // display name, no `custom-` prefix — used to be silently ignored
    // (unrecognised literal agent id), leaving the delivery on `agy`. It must
    // now resolve straight to the provider.
    const customProviders = [{ id: 'custom-claude:omniroute', name: 'claude-code-local' }];
    expect(
      resolveLabelOverrides(
        ['agent:claude-code-local'],
        ['claude', 'agy', 'codex', 'opencode', 'pi'],
        undefined,
        undefined,
        undefined,
        customProviders,
      ),
    ).toEqual({ agent: 'custom-claude:omniroute' });
  });

  it('a literal coding agent id always wins over a same-named custom provider', () => {
    // Cannot happen through the API today (CustomClaudeProviderStore refuses
    // to create a provider whose name collides with a coding agent id), but
    // the resolution order is what actually enforces "never shadow", so it is
    // asserted here independent of that guard.
    const customProviders = [{ id: 'custom-claude:agy-imposter', name: 'agy' }];
    expect(
      resolveLabelOverrides(['agent:agy'], ['claude', 'agy'], undefined, undefined, undefined, customProviders),
    ).toEqual({ agent: 'agy' });
  });

  it('still requires the explicit custom- prefix to take priority over a plain-name match', () => {
    // Two providers, one of whose name happens to be a substring/slug that a
    // plain label alone would be ambiguous about — the `custom-` prefix form
    // stays available so an operator can always be explicit.
    const customProviders = [
      { id: 'custom-claude:claude-code-deepseek-a1b2', name: 'Claude Code (DeepSeek)' },
      { id: 'custom-claude:local-9f3e', name: 'claude-code-local' },
    ];
    expect(
      resolveLabelOverrides(
        ['agent:custom-claude-code-deepseek'],
        ['claude'],
        undefined,
        undefined,
        undefined,
        customProviders,
      ),
    ).toEqual({ agent: 'custom-claude:claude-code-deepseek-a1b2' });
    expect(
      resolveLabelOverrides(
        ['agent:claude-code-local'],
        ['claude'],
        undefined,
        undefined,
        undefined,
        customProviders,
      ),
    ).toEqual({ agent: 'custom-claude:local-9f3e' });
  });

  it('takes the last matching label when multiple agent/model labels are present', () => {
    const available = ['claude', 'agy', 'codex'];
    expect(
      resolveLabelOverrides(['agent:claude', 'agent:agy', 'model:haiku', 'model:sonnet-3.7'], available),
    ).toEqual({ agent: 'agy', model: 'sonnet-3.7' });
  });

  it('returns empty object when no matching labels exist', () => {
    expect(resolveLabelOverrides(['bug', 'frontend', 'urgent'])).toEqual({});
    expect(resolveLabelOverrides([])).toEqual({});
  });

  it('resolves model overrides against availableModels using wire ID, slug, and fuzzy matching', () => {
    const available = ['agy', 'claude'];
    const models = [
      { value: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
      { value: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash (High)' },
      { value: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
      { value: 'claude-sonnet-5', displayName: 'Claude Sonnet 5', resolvedModel: 'claude-sonnet-5-wire' },
      { value: 'claude-3-5-haiku', displayName: 'Claude 3.5 Haiku' },
    ];

    // Exact slug matching for models with spaces in display name
    expect(
      resolveLabelOverrides(['agent:agy', 'model:gpt-oss-120b-medium'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'gpt-oss-120b-medium' });

    expect(
      resolveLabelOverrides(['agent:agy', 'model-gpt-oss-120b-medium'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'gpt-oss-120b-medium' });

    // Fuzzy "main part" matching
    expect(
      resolveLabelOverrides(['agent:agy', 'model:Sonnet'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'claude-sonnet-5' });

    expect(
      resolveLabelOverrides(['agent:agy', 'model:gemini-flash'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'gemini-3.8-flash' });

    expect(
      resolveLabelOverrides(['agent:agy', 'model:gpt-oss'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'gpt-oss-120b-medium' });

    expect(
      resolveLabelOverrides(['agent:agy', 'model:haiku'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'claude-3-5-haiku' });

    // Preference for defaultModel in fuzzy tie-breaking
    expect(
      resolveLabelOverrides(['agent:agy', 'model:gemini-flash'], available, undefined, models, 'gemini-2.5-flash'),
    ).toEqual({ agent: 'agy', model: 'gemini-2.5-flash' });

    // Fallback when model is unlisted
    expect(
      resolveLabelOverrides(['agent:agy', 'model:unknown-custom-model'], available, undefined, models),
    ).toEqual({ agent: 'agy', model: 'unknown-custom-model' });
  });
});

describe('resolveModelOverride', () => {
  const models = [
    { value: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
    { value: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash' },
    { value: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
    { value: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' },
    { value: 'gpt-4o', displayName: 'GPT-4o' },
  ];

  it('matches exact wire value (case-insensitive)', () => {
    expect(resolveModelOverride('gpt-4o', models)).toBe('gpt-4o');
    expect(resolveModelOverride('GPT-4O', models)).toBe('gpt-4o');
  });

  it('matches exact slug of display name', () => {
    expect(resolveModelOverride('gpt-oss-120b-medium', models)).toBe('gpt-oss-120b-medium');
    expect(resolveModelOverride('gemini-3-8-flash', models)).toBe('gemini-3.8-flash');
  });

  it('fuzzy matches main part tokens', () => {
    expect(resolveModelOverride('Sonnet', models)).toBe('claude-sonnet-5');
    expect(resolveModelOverride('sonnet-5', models)).toBe('claude-sonnet-5');
    expect(resolveModelOverride('gemini-flash', models)).toBe('gemini-3.8-flash');
    expect(resolveModelOverride('gpt-oss', models)).toBe('gpt-oss-120b-medium');
  });

  it('disambiguates by defaultModel if specified', () => {
    expect(resolveModelOverride('gemini-flash', models, 'gemini-2.5-flash')).toBe('gemini-2.5-flash');
  });

  it('falls back to candidate string if no match found or models empty', () => {
    expect(resolveModelOverride('custom-xyz', models)).toBe('custom-xyz');
    expect(resolveModelOverride('gpt-4o', [])).toBe('gpt-4o');
    expect(resolveModelOverride('   ', models)).toBe('');
  });
});

describe('sanitizeBranchSegment', () => {
  it('sanitizes component names for branch safety', () => {
    expect(sanitizeBranchSegment('Auth')).toBe('Auth');
    expect(sanitizeBranchSegment('frontend-ui')).toBe('frontend-ui');
    expect(sanitizeBranchSegment('user management / auth')).toBe('user-management-auth');
    expect(sanitizeBranchSegment('feature/component')).toBe('feature-component');
    expect(sanitizeBranchSegment('...special$$chars!@#...')).toBe('special-chars');
    expect(sanitizeBranchSegment('   trailing-spaces   ')).toBe('trailing-spaces');
  });
});

describe('hasSkipQueueLabel', () => {
  it('matches the bare skip-queue label case-insensitively and trimmed', () => {
    expect(hasSkipQueueLabel(['skip-queue'])).toBe(true);
    expect(hasSkipQueueLabel(['Skip-Queue'])).toBe(true);
    expect(hasSkipQueueLabel(['  skip-queue  '])).toBe(true);
    expect(hasSkipQueueLabel(['agent-ready', 'skip-queue', 'other'])).toBe(true);
  });

  it('does not match when the label is absent, or only a substring/prefixed label', () => {
    expect(hasSkipQueueLabel([])).toBe(false);
    expect(hasSkipQueueLabel(['agent-ready'])).toBe(false);
    // Not a key:value label like `agent:`/`model:` — no prefix form is recognised.
    expect(hasSkipQueueLabel(['agent:skip-queue'])).toBe(false);
    expect(hasSkipQueueLabel(['skip-queue-please'])).toBe(false);
    expect(hasSkipQueueLabel(['not-skip-queue'])).toBe(false);
  });
});

describe('resolveComponentBranchName', () => {
  it('constructs feature/XXXX branch name from component', () => {
    expect(resolveComponentBranchName('Auth')).toBe('feature/Auth');
    expect(resolveComponentBranchName('frontend-ui')).toBe('feature/frontend-ui');
    expect(resolveComponentBranchName('user / auth')).toBe('feature/user-auth');
  });

  it('returns null for empty or invalid components', () => {
    expect(resolveComponentBranchName(null)).toBe(null);
    expect(resolveComponentBranchName(undefined)).toBe(null);
    expect(resolveComponentBranchName('')).toBe(null);
    expect(resolveComponentBranchName('   ')).toBe(null);
    expect(resolveComponentBranchName('$$$')).toBe(null);
  });
});
