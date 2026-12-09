import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FORGEJO_ACTIONS_SAMPLE_PAYLOAD,
  FORGEJO_ISSUE_SAMPLE_PAYLOAD,
} from '@pocketagent/protocol';
import { readWebhookDeliveries } from '../src/db/index.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options?: { abortController?: AbortController } } = {}) => ({
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<never>>((resolve) => {
            const signal = options?.abortController?.signal;
            if (!signal) return;
            if (signal.aborted) {
              resolve({ value: undefined as never, done: true });
              return;
            }
            signal.addEventListener(
              'abort',
              () => resolve({ value: undefined as never, done: true }),
              { once: true },
            );
          }),
      };
    },
    interrupt: async () => {},
    setPermissionMode: async () => {},
    supportedModels: async () => [],
    supportedCommands: async () => [],
    setModel: async () => {},
    applyFlagSettings: async () => {},
  }),
}));

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
});

afterEach(async () => {
  await ctx.cleanup();
});

const post = (url: string, payload?: unknown) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: authHeaders(ctx.cookie),
    ...(payload !== undefined ? { payload } : {}),
  });

function signHmacHex(secret: string, rawBody: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

describe('forgejo-actions webhook end-to-end', () => {
  it('verifies X-Forgejo-Signature (bare hex) and X-Hub-Signature-256 and runs on failure + recover', async () => {
    const created = await post('/api/webhooks', {
      name: 'Forgejo CI',
      slug: 'forgejo-ci',
      cwd: ctx.projectDir,
      agent: 'claude',
      authMode: 'hmac',
      overlapPolicy: 'allow',
      directoryPolicy: 'allow',
      config: {
        type: 'forgejo-actions',
        filter: { buildStates: ['Failed', 'Recovered'] },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { secret, webhook } = created.json();

    // 1. Bad signature -> 401
    const failBody = JSON.stringify(FORGEJO_ACTIONS_SAMPLE_PAYLOAD);
    const badRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-ci',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': '0'.repeat(64),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: failBody,
    });
    expect(badRes.statusCode).toBe(401);

    // 2. Valid X-Forgejo-Signature (bare hex) on action_run_failure -> runs
    const failRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-ci',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, failBody),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
        'x-forgejo-delivery': '11111111-1111-1111-1111-111111111111',
      },
      payload: failBody,
    });
    expect(failRes.statusCode, failRes.body).toBe(202);
    expect(failRes.json().status).toBe('running');

    // 3. Valid X-Hub-Signature-256 on action_run_recover -> runs
    const recoverBody = JSON.stringify({
      ...(FORGEJO_ACTIONS_SAMPLE_PAYLOAD as object),
      action: 'recover',
      event: 'action_run_recover',
      run: {
        ...((FORGEJO_ACTIONS_SAMPLE_PAYLOAD as { run: object }).run),
        id: 1429,
        index_in_repo: 43,
        status: 'success',
      },
    });
    const recoverRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-ci',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': `sha256=${signHmacHex(secret, recoverBody)}`,
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_recover',
      },
      payload: recoverBody,
    });
    expect(recoverRes.statusCode, recoverRes.body).toBe(202);
    expect(recoverRes.json().status).toBe('running');

    // 4. Subsequent plain action_run_success (after recover, not failure) -> filtered
    const successBody = JSON.stringify({
      ...(FORGEJO_ACTIONS_SAMPLE_PAYLOAD as object),
      action: 'success',
      event: 'action_run_success',
      run: {
        ...((FORGEJO_ACTIONS_SAMPLE_PAYLOAD as { run: object }).run),
        id: 1430,
        index_in_repo: 44,
        status: 'success',
      },
    });
    const successRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-ci',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, successBody),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_success',
      },
      payload: successBody,
    });
    expect(successRes.statusCode).toBe(202);
    expect(successRes.json().status).toBe('filtered');

    // Verify delivery rows captured event & delivery header
    const rows = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 10 });
    expect(rows.some((r) => r.delivery_header === '11111111-1111-1111-1111-111111111111')).toBe(true);
  });

  it('promotes action_run_success immediately after a Failed delivery to Recovered', async () => {
    const created = await post('/api/webhooks', {
      name: 'Forgejo CI First Success',
      slug: 'forgejo-ci-first',
      cwd: ctx.projectDir,
      agent: 'claude',
      authMode: 'hmac',
      overlapPolicy: 'allow',
      directoryPolicy: 'allow',
      config: {
        type: 'forgejo-actions',
        filter: { buildStates: ['Failed', 'Recovered'] },
      },
    });
    const { secret } = created.json();

    const failBody = JSON.stringify(FORGEJO_ACTIONS_SAMPLE_PAYLOAD);
    const r1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-ci-first',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, failBody),
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: failBody,
    });
    expect(r1.json().status).toBe('running');

    // User only subscribed to action_run_success, not action_run_recover
    const firstGreenBody = JSON.stringify({
      ...(FORGEJO_ACTIONS_SAMPLE_PAYLOAD as object),
      action: 'success',
      event: 'action_run_success',
      run: {
        ...((FORGEJO_ACTIONS_SAMPLE_PAYLOAD as { run: object }).run),
        id: 2000,
        index_in_repo: 43,
        status: 'success',
      },
    });
    const r2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-ci-first',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, firstGreenBody),
        'x-forgejo-event-type': 'action_run_success',
      },
      payload: firstGreenBody,
    });
    expect(r2.json().status).toBe('running');
  });

  it('supports repoMap routing and body-based route accept/dismiss for owner/repo keys', async () => {
    const repoDir = `${ctx.workspaceRoot}/iqb-repo`;
    fs.mkdirSync(repoDir, { recursive: true });

    const created = await post('/api/webhooks', {
      name: 'Forgejo Routed',
      slug: 'forgejo-routed',
      cwd: ctx.projectDir,
      agent: 'claude',
      authMode: 'hmac',
      config: {
        type: 'forgejo-actions',
        filter: {},
        repoMap: [{ repo: 'stoneshi/other-repo', cwd: ctx.projectDir }],
      },
    });
    expect(created.statusCode).toBe(201);
    const { webhook } = created.json();

    // Accept route via body-based endpoint (no %2F in path!)
    const acceptRes = await post(`/api/webhooks/${webhook.id}/routes/accept`, {
      routeKey: 'stoneshi/interview-question-bank',
      cwd: repoDir,
    });
    expect(acceptRes.statusCode, acceptRes.body).toBe(200);
    expect(acceptRes.json().webhook.config.repoMap).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: 'stoneshi/interview-question-bank', cwd: repoDir }),
      ]),
    );

    const dismissRes = await post(`/api/webhooks/${webhook.id}/routes/dismiss`, {
      routeKey: 'stoneshi/interview-question-bank',
    });
    expect(dismissRes.statusCode, dismissRes.body).toBe(200);
  });

  it('accepts and dispatches real Forgejo 15.0.12 deliveries with run.repository and repoMap routing', async () => {
    const repoDir = `${ctx.workspaceRoot}/iqb-real`;
    fs.mkdirSync(repoDir, { recursive: true });

    const created = await post('/api/webhooks', {
      name: 'Fix failed Forgejo build (iqb)',
      slug: 'forgejo-build-iqb-real',
      cwd: repoDir,
      agent: 'claude',
      authMode: 'hmac',
      overlapPolicy: 'allow',
      directoryPolicy: 'allow',
      config: {
        type: 'forgejo-actions',
        filter: {
          repositories: ['stoneshi/interview-question-bank'],
          buildStates: ['Failed', 'Recovered'],
        },
        repoMap: [{ repo: 'stoneshi/interview-question-bank', cwd: repoDir }],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { secret, webhook } = created.json();

    const body = JSON.stringify({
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
        html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/375',
        repository: {
          name: 'interview-question-bank',
          full_name: 'stoneshi/interview-question-bank',
          owner: { login: 'stoneshi', username: 'stoneshi' },
          html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank',
          clone_url: 'https://git.shifamily.com/stoneshi/interview-question-bank.git',
          ssh_url: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        },
        trigger_user: { login: 'stoneshi', username: 'stoneshi', full_name: '' },
        event_payload: JSON.stringify({
          ref: 'refs/heads/main',
          head_commit: { message: 'Add context-aware Fast AI Translate action\n' },
        }),
      },
    });

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-build-iqb-real',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, body),
        'x-forgejo-event': 'action_run',
        'x-forgejo-delivery': '33333333-3333-3333-3333-333333333333',
      },
      payload: body,
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().status).toBe('running');

    const rows = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 5 });
    expect(rows[0]?.project_key).toBe('stoneshi/interview-question-bank');
    expect(rows[0]?.rendered_prompt).toContain('Repository: stoneshi/interview-question-bank');
    expect(rows[0]?.rendered_prompt).toContain('Add context-aware Fast AI Translate action');
  });
});

describe('forgejo-issue webhook end-to-end', () => {
  it('handles HMAC delivery, label filter, template routing by label, and preview', async () => {
    const created = await post('/api/webhooks', {
      name: 'Forgejo Issues',
      slug: 'forgejo-issues',
      cwd: ctx.projectDir,
      agent: 'claude',
      authMode: 'hmac',
      autoSelectAgentModel: true,
      skipQueueLabelEnabled: true,
      config: {
        type: 'forgejo-issue',
        filter: {
          events: ['issues:opened', 'issue_comment:created'],
          labels: ['agent-ready'],
        },
        promptTemplateMap: [
          { label: 'bug', promptTemplate: 'BUG_TEMPLATE {{issue.key}} {{issue.title}}' },
          { label: 'All labels', promptTemplate: 'FALLBACK {{issue.key}}' },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const { secret, webhook } = created.json();

    // Preview uses sample payload & matches `bug` label rule
    const previewRes = await post(`/api/webhooks/${webhook.id}/preview`, {});
    expect(previewRes.statusCode, previewRes.body).toBe(200);
    expect(previewRes.json().prompt).toContain('BUG_TEMPLATE stoneshi/interview-question-bank#42');
    expect(previewRes.json().filteredReason).toBeNull();

    // Real HMAC delivery with X-Forgejo-Signature
    const body = JSON.stringify(FORGEJO_ISSUE_SAMPLE_PAYLOAD);
    const deliveryRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/forgejo-issues',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, body),
        'x-forgejo-event': 'issues',
        'x-forgejo-delivery': '22222222-2222-2222-2222-222222222222',
      },
      payload: body,
    });
    expect(deliveryRes.statusCode, deliveryRes.body).toBe(202);
    expect(deliveryRes.json().status).toBe('running');
  });
});
