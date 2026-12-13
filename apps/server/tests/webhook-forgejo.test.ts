import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE,
  DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE,
  FORGEJO_ACTIONS_PROMPT_TEMPLATES,
  FORGEJO_ACTIONS_SAMPLE_PAYLOAD,
  FORGEJO_ISSUE_PROMPT_TEMPLATES,
  FORGEJO_ISSUE_SAMPLE_PAYLOAD,
  describeForgejoIssueChange,
  forgejoActionsTemplateVariables,
  forgejoIssueTemplateVariables,
  renderForgejoActionsTemplate,
  renderForgejoIssueTemplate,
} from '@pocketagent/protocol';
import {
  describeForgejoActionsFilter,
  evaluateForgejoActionsFilter,
  parseForgejoActionsEvent,
  resolveForgejoRepoRoute,
  resolvePromptTemplateByForgejoBuildState,
} from '../src/webhooks/forgejo-actions.js';
import {
  describeForgejoIssueFilter,
  evaluateForgejoIssueFilter,
  parseForgejoIssueEvent,
  resolvePromptTemplateByForgejoLabels,
} from '../src/webhooks/forgejo-issue.js';

describe('Forgejo Actions parser & filter', () => {
  it('parses Forgejo 15.0.12 action_run_failure payloads', () => {
    const res = parseForgejoActionsEvent(FORGEJO_ACTIONS_SAMPLE_PAYLOAD, {
      headerEvent: 'action_run',
      headerEventType: 'action_run_failure',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.facts.event).toBe('action_run_failure');
    expect(res.facts.buildState).toBe('Failed');
    expect(res.facts.repoFullName).toBe('stoneshi/interview-question-bank');
    expect(res.facts.workflow).toBe('build-image.yml');
    expect(res.facts.subjectKey).toBe('stoneshi/interview-question-bank:build-image.yml');
    expect(res.facts.branch).toBe('main');
    expect(res.facts.runNumber).toBe(42);
    expect(res.facts.repositoryUrls.length).toBeGreaterThanOrEqual(2);
  });

  it('parses Forgejo 15.0.12 action_run_recover as Recovered (first success)', () => {
    const res = parseForgejoActionsEvent(
      {
        action: 'recover',
        run: {
          id: 1429,
          index_in_repo: 43,
          workflow_id: '.forgejo/workflows/build-image.yml',
          status: 'success',
          prettyref: 'refs/heads/main',
          commit_sha: 'deadbeef',
        },
        repository: {
          full_name: 'stoneshi/interview-question-bank',
          clone_url: 'https://git.shifamily.com/stoneshi/interview-question-bank.git',
        },
      },
      { headerEvent: 'action_run_recover', headerEventType: 'action_run_recover' },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.facts.event).toBe('action_run_recover');
    expect(res.facts.buildState).toBe('Recovered');
    expect(res.facts.workflow).toBe('build-image.yml');
  });

  it('parses Forgejo v17+ / Gitea workflow_run payloads defensively', () => {
    const res = parseForgejoActionsEvent(
      {
        action: 'completed',
        workflow_run: {
          id: 999,
          run_number: 12,
          path: '.forgejo/workflows/ci.yml',
          head_branch: 'develop',
          head_sha: '1234567',
          status: 'completed',
          conclusion: 'failure',
        },
        repository: { full_name: 'org/app' },
      },
      { headerEvent: 'workflow_run' },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.facts.buildState).toBe('Failed');
    expect(res.facts.workflow).toBe('ci.yml');
    expect(res.facts.branch).toBe('develop');
  });

  it('rejects payloads without a valid repository full_name', () => {
    const res = parseForgejoActionsEvent({ run: { id: 1 } });
    expect(res.ok).toBe(false);
  });

  it('evaluates repository, workflow, branch, buildState, and excludeActors filters', () => {
    const parsed = parseForgejoActionsEvent(FORGEJO_ACTIONS_SAMPLE_PAYLOAD, {
      headerEventType: 'action_run_failure',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(
      evaluateForgejoActionsFilter(
        {
          repositories: ['STONESHI/INTERVIEW-QUESTION-BANK'],
          workflows: ['build-image.yml'],
          branches: ['main'],
          buildStates: ['Failed', 'Recovered'],
        },
        parsed.facts,
      ),
    ).toEqual({ matched: true });

    const wrongState = evaluateForgejoActionsFilter(
      { buildStates: ['Recovered'] },
      parsed.facts,
    );
    expect(wrongState.matched).toBe(false);

    const wrongBranch = evaluateForgejoActionsFilter(
      { branches: ['release'] },
      parsed.facts,
    );
    expect(wrongBranch.matched).toBe(false);

    const excluded = evaluateForgejoActionsFilter(
      { excludeActors: ['stoneshi'] },
      parsed.facts,
    );
    expect(excluded.matched).toBe(false);

    expect(describeForgejoActionsFilter({ buildStates: ['Failed', 'Recovered'] })).toContain(
      'Failed, Recovered',
    );
  });

  it('routes repos case-insensitively and resolves build-state prompt templates', () => {
    expect(
      resolveForgejoRepoRoute(
        [{ repo: 'stoneshi/interview-question-bank', cwd: '/repos/iqb' }],
        '/default',
        'StoneShi/Interview-Question-Bank',
      ),
    ).toEqual({ matched: true, cwd: '/repos/iqb' });

    const unmapped = resolveForgejoRepoRoute(
      [{ repo: 'stoneshi/other', cwd: '/repos/other' }],
      '/default',
      'stoneshi/interview-question-bank',
    );
    expect(unmapped.matched).toBe(false);

    const tpl = resolvePromptTemplateByForgejoBuildState(
      [
        { buildState: 'Recovered', promptTemplate: 'Green again!' },
        { buildState: 'All states', promptTemplate: 'Fallback' },
      ],
      'Default',
      'Recovered',
    );
    expect(tpl).toBe('Green again!');
  });

  it('renders Forgejo Actions templates with nonce fencing around untrusted prose', () => {
    const vars = forgejoActionsTemplateVariables(FORGEJO_ACTIONS_SAMPLE_PAYLOAD, {
      webhookName: 'CI Watcher',
      deliveryId: 'del-1',
      headerEvent: 'action_run_failure',
    });
    const rendered = renderForgejoActionsTemplate(DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE, vars, {
      nonce: 'deadbeef12345678',
    });
    expect(rendered.text).toContain('<<<FORGEJO run.title deadbeef12345678>>>');
    expect(rendered.text).toContain('stoneshi/interview-question-bank');
    expect(rendered.text).toContain('build-image.yml');
    expect(rendered.missing).toEqual([]);
  });

  it('parses real Forgejo 15.0.12 payloads where repository is nested under run and event_payload is JSON-encoded', () => {
    const realPayload = {
      action: 'failure',
      prior_status: 'running',
      run: {
        id: 375,
        index_in_repo: 375,
        workflow_id: 'build-image.yml',
        title: 'Add context-aware Fast AI Translate action',
        prettyref: 'main',
        commit_sha: '2dee0f80988d0594770c61f418a97aa5d95f7799',
        trigger_event: 'push',
        status: 'failure',
        started: '2026-12-08T19:51:06-08:00',
        stopped: '2026-12-08T19:51:57-08:00',
        html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/375',
        repository: {
          id: 3,
          name: 'interview-question-bank',
          full_name: 'stoneshi/interview-question-bank',
          owner: { login: 'stoneshi', username: 'stoneshi', full_name: '' },
          html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank',
          clone_url: 'https://git.shifamily.com/stoneshi/interview-question-bank.git',
          ssh_url: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        },
        trigger_user: {
          login: 'stoneshi',
          username: 'stoneshi',
          full_name: '',
          email: 'stonexp@gmail.com',
        },
        event_payload: JSON.stringify({
          ref: 'refs/heads/main',
          head_commit: {
            id: '2dee0f80988d0594770c61f418a97aa5d95f7799',
            message: 'Add context-aware Fast AI Translate action\n',
          },
          sender: { login: 'stoneshi', username: 'stoneshi', full_name: '' },
        }),
      },
    };

    const parsed = parseForgejoActionsEvent(realPayload, {
      headerEvent: 'action_run',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.facts.event).toBe('action_run_failure');
    expect(parsed.facts.buildState).toBe('Failed');
    expect(parsed.facts.repoFullName).toBe('stoneshi/interview-question-bank');
    expect(parsed.facts.subjectKey).toBe('stoneshi/interview-question-bank:build-image.yml');
    expect(parsed.facts.workflow).toBe('build-image.yml');
    expect(parsed.facts.branch).toBe('main');
    expect(parsed.facts.ref).toBe('refs/heads/main');
    expect(parsed.facts.runNumber).toBe(375);
    expect(parsed.facts.actor).toBe('stoneshi');
    expect(parsed.facts.repositoryUrls).toEqual([
      'https://git.shifamily.com/stoneshi/interview-question-bank.git',
      'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
      'https://git.shifamily.com/stoneshi/interview-question-bank',
    ]);

    const vars = forgejoActionsTemplateVariables(realPayload, {
      webhookName: 'Fix failed Forgejo build (iqb)',
      deliveryId: 'del-375',
      headerEvent: parsed.facts.event,
      resolvedState: parsed.facts.buildState,
    });
    expect(vars['repo.fullName']).toBe('stoneshi/interview-question-bank');
    expect(vars['repo.name']).toBe('interview-question-bank');
    expect(vars['repo.owner']).toBe('stoneshi');
    expect(vars['repo.url']).toBe('https://git.shifamily.com/stoneshi/interview-question-bank');
    expect(vars['run.branch']).toBe('main');
    expect(vars['run.ref']).toBe('refs/heads/main');
    expect(vars['commit.message']).toBe('Add context-aware Fast AI Translate action\n');
    expect(vars['actor.login']).toBe('stoneshi');
    expect(vars['actor.name']).toBe('stoneshi');

    const rendered = renderForgejoActionsTemplate(DEFAULT_FORGEJO_ACTIONS_PROMPT_TEMPLATE, vars, {
      nonce: 'deadbeef12345678',
    });
    expect(rendered.text).toContain('Repository: stoneshi/interview-question-bank');
    expect(rendered.text).toContain('Add context-aware Fast AI Translate action');
    expect(rendered.text).toContain(
      'https://git.shifamily.com/api/v1/repos/stoneshi/interview-question-bank/actions/runs/375/jobs',
    );
    expect(rendered.missing).toEqual([]);
  });

  it('derives forgejo.apiUrl (including subpath deployments) and includes v17 log API guidance in all Actions presets', () => {
    const subpathVars = forgejoActionsTemplateVariables(
      {
        action: 'failure',
        run: { id: 99, index_in_repo: 7, workflow_id: 'ci.yml', status: 'failure' },
        repository: {
          full_name: 'acme/app',
          html_url: 'https://code.example.com/git/acme/app',
        },
      },
      { webhookName: 'CI', deliveryId: 'del-sub' },
    );
    expect(subpathVars['forgejo.apiUrl']).toBe('https://code.example.com/git/api/v1');

    const vars = forgejoActionsTemplateVariables(FORGEJO_ACTIONS_SAMPLE_PAYLOAD, {
      webhookName: 'CI',
      deliveryId: 'del-presets',
      headerEvent: 'action_run_failure',
    });
    expect(vars['forgejo.apiUrl']).toBe('https://git.shifamily.com/api/v1');
    for (const preset of FORGEJO_ACTIONS_PROMPT_TEMPLATES) {
      const rendered = renderForgejoActionsTemplate(preset.template, vars, {
        nonce: 'deadbeef12345678',
      });
      expect(rendered.missing).toEqual([]);
      expect(rendered.text).toContain('FORGEJO_API_KEY');
      expect(rendered.text).toContain(
        'https://git.shifamily.com/api/v1/repos/stoneshi/interview-question-bank/actions/runs/1428/jobs',
      );
      expect(rendered.text).toContain('/actions/jobs/<job_id>/logs?step=<number>');
    }
  });
});

describe('Forgejo Issue parser & filter', () => {
  it('parses Forgejo issues and issue_comment payloads', () => {
    const res = parseForgejoIssueEvent(FORGEJO_ISSUE_SAMPLE_PAYLOAD, {
      headerEvent: 'issues',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.facts.event).toBe('issues:opened');
    expect(res.facts.issueKey).toBe('stoneshi/interview-question-bank#42');
    expect(res.facts.labels).toEqual(['agent-ready', 'bug']);
    expect(res.facts.assignees).toContain('bamboozen');
    expect(res.facts.isPullRequest).toBe(false);
  });

  it('excludes pull request comments by default and honors opt-in', () => {
    const prCommentPayload = {
      action: 'created',
      is_pull: true,
      issue: {
        number: 7,
        title: 'PR title',
        state: 'open',
        pull_request: { merged: false },
        labels: [{ name: 'agent-ready' }],
      },
      comment: { id: 1, body: 'LGTM', user: { login: 'stoneshi' } },
      repository: { full_name: 'stoneshi/app' },
      sender: { login: 'stoneshi' },
    };
    const parsed = parseForgejoIssueEvent(prCommentPayload, { headerEvent: 'issue_comment' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.facts.isPullRequest).toBe(true);
    expect(evaluateForgejoIssueFilter({}, parsed.facts).matched).toBe(false);
    expect(
      evaluateForgejoIssueFilter({ includePullRequestComments: true }, parsed.facts).matched,
    ).toBe(true);
  });

  it('supports PA-197 self-echo suppression and label/event/assignee filters', () => {
    const parsed = parseForgejoIssueEvent(FORGEJO_ISSUE_SAMPLE_PAYLOAD, {
      headerEvent: 'issues',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(
      evaluateForgejoIssueFilter(
        {
          events: ['issues:opened'],
          repositories: ['stoneshi/interview-question-bank'],
          labels: ['agent-ready', 'bug'],
          labelMode: 'all',
          assignees: ['Bamboozen'],
          states: ['open'],
        },
        parsed.facts,
      ),
    ).toEqual({ matched: true });

    // Self-echo blocked while delivery is open or within grace window, allowed outside grace window
    const openEcho = evaluateForgejoIssueFilter(
      { excludeActors: ['stoneshi'], echoGraceSeconds: 120 },
      parsed.facts,
      { hasOpenDelivery: true, lastSettledAt: null, now: 100_000 },
    );
    expect(openEcho.matched).toBe(false);

    const recentEcho = evaluateForgejoIssueFilter(
      { excludeActors: ['stoneshi'], echoGraceSeconds: 120 },
      parsed.facts,
      { hasOpenDelivery: false, lastSettledAt: 90_000, now: 100_000 },
    );
    expect(recentEcho.matched).toBe(false);

    const outsideGrace = evaluateForgejoIssueFilter(
      { excludeActors: ['stoneshi'], echoGraceSeconds: 120 },
      parsed.facts,
      { hasOpenDelivery: false, lastSettledAt: 10_000, now: 500_000 },
    );
    expect(outsideGrace.matched).toBe(true);

    expect(describeForgejoIssueFilter({ labels: ['agent-ready'] })).toContain('agent-ready');
  });

  it('resolves prompt templates by Forgejo issue label with fallback', () => {
    const map = [
      { label: 'bug', promptTemplate: 'Bug prompt' },
      { label: 'All labels', promptTemplate: 'Fallback prompt' },
    ];
    expect(resolvePromptTemplateByForgejoLabels(map, 'Default', ['agent-ready', 'bug'])).toBe(
      'Bug prompt',
    );
    expect(resolvePromptTemplateByForgejoLabels(map, 'Default', ['agent-ready'])).toBe(
      'Fallback prompt',
    );
  });

  it('renders Forgejo issue templates with change headline and nonce fencing', () => {
    const approvalPayload = {
      ...(FORGEJO_ISSUE_SAMPLE_PAYLOAD as object),
      action: 'labeled',
      label: { name: 'approve' },
    };
    expect(describeForgejoIssueChange(approvalPayload, 'issues')).toBe('Stone Shi approved');

    const vars = forgejoIssueTemplateVariables(approvalPayload, {
      webhookName: 'Forgejo Triage',
      deliveryId: 'del-2',
      headerEvent: 'issues',
    });
    const rendered = renderForgejoIssueTemplate(DEFAULT_FORGEJO_ISSUE_PROMPT_TEMPLATE, vars, {
      nonce: 'cafebabe12345678',
    });
    expect(rendered.text).toContain('<<<FORGEJO issue.title cafebabe12345678>>>');
    expect(rendered.text).toContain('<<<FORGEJO change.headline cafebabe12345678>>>');
    expect(rendered.text).toContain('Stone Shi approved');
    expect(rendered.missing).toEqual([]);

    for (const preset of FORGEJO_ISSUE_PROMPT_TEMPLATES) {
      const presetRendered = renderForgejoIssueTemplate(preset.template, vars, {
        nonce: 'cafebabe12345678',
      });
      expect(presetRendered.missing).toEqual([]);
      expect(presetRendered.text).toContain('FORGEJO_API_KEY');
      expect(presetRendered.text).toContain(
        'https://git.shifamily.com/api/v1/repos/stoneshi/interview-question-bank/issues/42/comments',
      );
    }
  });
});
