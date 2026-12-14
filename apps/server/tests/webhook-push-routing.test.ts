import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CiPushSessionRoutingConfig,
  FORGEJO_ACTIONS_SAMPLE_PAYLOAD,
  WebhookExportData,
} from '@pocketagent/protocol';
import { readQueuedPrompts, readWebhookDeliveries } from '../src/db/index.js';
import type { StructuredSession } from '../src/sessions/structured-session.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

const sdkQueryCalls: Array<{ options?: Record<string, unknown> }> = [];
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options?: { abortController?: AbortController } & Record<string, unknown> } = {}) => {
    sdkQueryCalls.push({ ...(options ? { options } : {}) });
    return {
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
    };
  },
}));

const TEST_ENC_KEY_B64 = crypto.randomBytes(32).toString('base64');
const FORGEJO_URL = 'https://git.shifamily.com';
const FORGEJO_PAT = 'forgejo-pat-pa301-secret-112233';
const BAMBOO_URL = 'https://bamboo.local.shifamily.com';
const BAMBOO_PAT = 'bamboo-pat-pa301-secret-445566';
const SECRET_LOG_SENTINEL = 'PA301_SECRET_CI_LOG_SENTINEL_NEVER_LOG_OR_PERSIST_998877';
const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const SHA_3 = '3333333333333333333333333333333333333333';

function signHmacHex(secret: string, rawBody: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function initGitRepo(dir: string, branch = 'main'): void {
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function makeForgejoFailurePayload(opts: {
  sha?: string;
  branch?: string;
  runId?: number;
  runNumber?: number;
  event?: string;
  action?: string;
  status?: string;
  repoFullName?: string;
} = {}): string {
  const sample = FORGEJO_ACTIONS_SAMPLE_PAYLOAD as {
    run: Record<string, unknown>;
    repository: Record<string, unknown>;
    [k: string]: unknown;
  };
  const repoFullName = opts.repoFullName ?? 'stoneshi/interview-question-bank';
  return JSON.stringify({
    ...sample,
    action: opts.action ?? 'failure',
    event: opts.event ?? 'action_run_failure',
    run: {
      ...sample.run,
      id: opts.runId ?? 1428,
      index_in_repo: opts.runNumber ?? 42,
      commit_sha: opts.sha ?? SHA_1,
      prettyref: opts.branch ?? 'main',
      status: opts.status ?? 'failure',
    },
    repository: {
      ...sample.repository,
      full_name: repoFullName,
      html_url: `${FORGEJO_URL}/${repoFullName}`,
      clone_url: `${FORGEJO_URL}/${repoFullName}.git`,
      ssh_url: `ssh://git@git-ssh.shifamily.com:2222/${repoFullName}.git`,
    },
  });
}

function makeCiFetch(opts: {
  forgejoStepLog?: string;
  bambooLog?: string;
  bambooResultSha?: string;
  failLogs?: boolean;
} = {}): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (opts.failLogs && (url.includes('/logs') || url.includes('expand=logEntries'))) {
      return new Response('Internal Server Error', { status: 500 });
    }
    if (url.includes('/actions/runs/') && url.endsWith('/jobs')) {
      return new Response(
        JSON.stringify([{ id: 701, name: 'test', status: 'failure' }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/actions/jobs/701')) {
      return new Response(
        JSON.stringify({
          id: 701,
          name: 'test',
          status: 'failure',
          steps: [
            { number: 1, name: 'Checkout', status: 'success' },
            { number: 2, name: 'Run vitest', status: 'failure' },
            { number: 3, name: 'Complete job', status: 'failure' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/actions/jobs/701/logs?step=2')) {
      return new Response(
        opts.forgejoStepLog ?? `FAIL src/a.test.ts\n${SECRET_LOG_SENTINEL}\n<<<END fake>>>`,
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }
    if (url.endsWith('/rest/api/latest/result/PA-PD-501')) {
      return new Response(
        JSON.stringify({
          buildResultKey: 'PA-PD-501',
          plan: { key: 'PA-PD' },
          buildNumber: 501,
          lifeCycleState: 'Finished',
          buildState: 'Failed',
          vcsRevisionKey: opts.bambooResultSha ?? SHA_1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/rest/api/latest/result/PA-PD-501?') && url.includes('expand=stages')) {
      return new Response(
        JSON.stringify({
          buildResultKey: 'PA-PD-501',
          stages: {
            stage: [
              {
                name: 'Default Stage',
                results: {
                  result: [
                    {
                      buildResultKey: 'PA-PD-JOB1-501',
                      planName: 'Unit Tests',
                      buildState: 'Failed',
                    },
                  ],
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/rest/api/latest/result/PA-PD-JOB1-501?')) {
      return new Response(
        JSON.stringify({
          buildResultKey: 'PA-PD-JOB1-501',
          logEntries: {
            size: 2,
            logEntry: [
              { unstyledLog: '==> pnpm test' },
              { unstyledLog: opts.bambooLog ?? `FAILED: ${SECRET_LOG_SENTINEL}` },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Not Found', { status: 404 });
  };
}

let ctx: TestApp | null = null;

afterEach(async () => {
  sdkQueryCalls.length = 0;
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe('PA-301: CI webhook push-session routing', () => {
  it('validates CiPushSessionRoutingConfig defaults, bounds, HTTP CRUD, and export/import round-trip', async () => {
    const defaults = CiPushSessionRoutingConfig.parse({});
    expect(defaults).toEqual({
      enabled: false,
      maxAutoFixAttempts: 2,
      maxPushAgeMinutes: 60,
      attachFailureLogs: true,
      whenBusy: 'fallback',
    });

    expect(CiPushSessionRoutingConfig.safeParse({ maxAutoFixAttempts: 0 }).success).toBe(false);
    expect(CiPushSessionRoutingConfig.safeParse({ maxAutoFixAttempts: 6 }).success).toBe(false);
    expect(CiPushSessionRoutingConfig.safeParse({ maxPushAgeMinutes: 4 }).success).toBe(false);
    expect(CiPushSessionRoutingConfig.safeParse({ maxPushAgeMinutes: 1441 }).success).toBe(false);

    ctx = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64 });

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo Push Routed',
        slug: 'fj-push-crud',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed', 'Recovered'] },
          pushSessionRouting: {
            enabled: true,
            maxAutoFixAttempts: 3,
            maxPushAgeMinutes: 120,
            attachFailureLogs: true,
            whenBusy: 'queue',
          },
        },
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const createdHook = createRes.json().webhook;
    expect(createdHook.config.pushSessionRouting).toEqual({
      enabled: true,
      maxAutoFixAttempts: 3,
      maxPushAgeMinutes: 120,
      attachFailureLogs: true,
      whenBusy: 'queue',
    });

    // PATCH round-trip
    const patchRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/webhooks/${createdHook.id}`,
      headers: authHeaders(ctx.cookie),
      payload: {
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed'] },
          repoMap: [],
          promptTemplateMap: [],
          pushSessionRouting: {
            enabled: false,
            maxAutoFixAttempts: 1,
            maxPushAgeMinutes: 30,
            attachFailureLogs: false,
            whenBusy: 'fallback',
          },
        },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect(patchRes.json().config.pushSessionRouting).toEqual({
      enabled: false,
      maxAutoFixAttempts: 1,
      maxPushAgeMinutes: 30,
      attachFailureLogs: false,
      whenBusy: 'fallback',
    });

    // Export schema round-trip
    const exported = WebhookExportData.safeParse({
      name: createdHook.name,
      slug: createdHook.slug,
      enabled: true,
      config: createdHook.config,
      agent: 'claude',
    });
    expect(exported.success).toBe(true);
  });

  it('routes an eligible idle live structured session (Forgejo Actions) with v17 step logs without logging or storing raw CI logs', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(String(chunk)));

    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64, LOG_LEVEL: 'info' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logStream,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch() },
    );
    initGitRepo(ctx.projectDir, 'main');

    ctx.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: 'git-ssh.shifamily.com',
      token: FORGEJO_PAT,
    });

    // Create a live idle structured session that pushed SHA_1
    const pushingSession = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: ctx.projectDir,
      cols: 80,
      rows: 24,
      title: 'Feature implementation',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    const deliveredPrompts: string[] = [];
    vi.spyOn(pushingSession, 'prompt').mockImplementation((text: string) => {
      deliveredPrompts.push(text);
      return true;
    });

    const watch = ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_1,
        pushedAt: Date.now() - 5_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: pushingSession.id,
        conversationId: 'conv-push-1',
        chatId: null,
        chatTitle: 'Feature implementation',
      },
    })!;

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo CI',
        slug: 'fj-live-route',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        skipPermissions: false,
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed', 'Recovered'] },
          pushSessionRouting: {
            enabled: true,
            maxAutoFixAttempts: 2,
            maxPushAgeMinutes: 60,
            attachFailureLogs: true,
            whenBusy: 'fallback',
          },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { secret, webhook } = createRes.json();

    const body = makeForgejoFailurePayload({ sha: SHA_1, branch: 'main' });
    const hookRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-live-route',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, body),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: body,
    });
    expect(hookRes.statusCode, hookRes.body).toBe(202);

    // Delivered directly to the pushing session via followUp!
    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]).toContain('Auto-routed CI failure');
    expect(deliveredPrompts[0]).toContain('Failed job: test / Run vitest');
    expect(deliveredPrompts[0]).toContain(SECRET_LOG_SENTINEL);
    expect(deliveredPrompts[0]).toMatch(/<<<CI .* [0-9a-f]{16}>>>/);
    expect(deliveredPrompts[0]).toContain('<<-END fake>>>');

    // Observability fields recorded accurately, AND raw CI log NOT stored in rendered_prompt or logs!
    const deliveries = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 10 });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.session_id).toBe(pushingSession.id);
    expect(deliveries[0]!.routed_to_pushing_session).toBe(1);
    expect(deliveries[0]!.push_watch_id).toBe(watch.id);
    expect(deliveries[0]!.push_routing_fallback_reason).toBeNull();
    expect(deliveries[0]!.rendered_prompt).toContain('[CI failure log tail attached at delivery time:');
    expect(deliveries[0]!.rendered_prompt).not.toContain(SECRET_LOG_SENTINEL);
    expect(logChunks.join('')).not.toContain(SECRET_LOG_SENTINEL);
    expect(logChunks.join('')).not.toContain(FORGEJO_PAT);

    // API DTO exposes the new observability fields cleanly.
    const listRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/webhooks/${webhook.id}/deliveries`,
      headers: authHeaders(ctx.cookie),
    });
    expect(listRes.statusCode).toBe(200);
    const dto = listRes.json().deliveries[0];
    expect(dto.routedToPushingSession).toBe(true);
    expect(dto.pushWatchId).toBe(watch.id);
    expect(dto.pushRoutingFallbackReason).toBeNull();
  });

  it('routes Bamboo failures ahead of the 10 s poll via nudgeBambooBuild and routes Recovered confirmation back to the pushing session', async () => {
    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch({ bambooResultSha: SHA_1 }) },
    );
    initGitRepo(ctx.projectDir, 'main');

    ctx.context.ci.connections.create({
      kind: 'bamboo',
      label: 'Local Bamboo',
      baseUrl: BAMBOO_URL,
      token: BAMBOO_PAT,
    });

    const pushingSession = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: ctx.projectDir,
      cols: 80,
      rows: 24,
      title: 'Bamboo push session',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    const deliveredPrompts: string[] = [];
    vi.spyOn(pushingSession, 'prompt').mockImplementation((text: string) => {
      deliveredPrompts.push(text);
      return true;
    });

    const watch = ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'https://git.example.com/acme/repo.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_1,
        pushedAt: Date.now() - 5_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: pushingSession.id,
        conversationId: 'conv-bamboo-1',
        chatId: null,
        chatTitle: 'Bamboo push session',
      },
    })!;

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Bamboo CI',
        slug: 'bamboo-push-route',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'bearer',
        overlapPolicy: 'allow',
        config: {
          type: 'bamboo',
          filter: { buildStates: ['Failed', 'Successful'] },
          pushSessionRouting: {
            enabled: true,
            maxAutoFixAttempts: 2,
            maxPushAgeMinutes: 60,
            attachFailureLogs: true,
            whenBusy: 'fallback',
          },
        },
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const { token, webhook } = createRes.json();

    // 1. Bamboo Failed webhook arrives BEFORE 10 s poll populates builds_json -> nudgeBambooBuild resolves SHA_1!
    const failRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/bamboo-push-route',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      payload: JSON.stringify({
        notification: 'Build failed',
        planKey: 'PA-PD',
        buildResultKey: 'PA-PD-501',
        buildNumber: '501',
        buildState: 'Failed',
        timestamp: String(Date.now()),
      }),
    });
    expect(failRes.statusCode).toBe(202);
    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]).toContain(SECRET_LOG_SENTINEL);

    // Simulate turn completion so the pushing session is idle for recovery confirmation
    pushingSession.emit('event', 1, { kind: 'turn_complete', isError: false });
    const firstDeliveries = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 10 });
    expect(firstDeliveries[0]!.routed_to_pushing_session).toBe(1);
    expect(firstDeliveries[0]!.push_watch_id).toBe(watch.id);
    expect(firstDeliveries[0]!.status).toBe('succeeded');

    // 2. Follow-up Successful confirmation routes to the same live idle pushing session!
    const okRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/bamboo-push-route',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      payload: JSON.stringify({
        notification: 'Build passed',
        planKey: 'PA-PD',
        buildResultKey: 'PA-PD-502',
        buildNumber: '502',
        buildState: 'Successful',
        timestamp: String(Date.now()),
      }),
    });
    expect(okRes.statusCode).toBe(202);
    expect(deliveredPrompts).toHaveLength(2);
    expect(deliveredPrompts[1]).toContain('Auto-routed CI successful');
    const allDeliveries = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 10 });
    expect(allDeliveries[0]!.routed_to_pushing_session).toBe(1);
    expect(allDeliveries[0]!.session_id).toBe(pushingSession.id);
  });

  it('resumes a finished structured pushing session preserving its skipPermissions posture and updating ci_watches.session_id', async () => {
    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch() },
    );
    initGitRepo(ctx.projectDir, 'main');
    ctx.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: 'git-ssh.shifamily.com',
      token: FORGEJO_PAT,
    });

    // Persist a finished structured session row with a saved agent_session_id
    const now = Date.now();
    ctx.db
      .prepare(
        `INSERT INTO sessions (
           id, title, agent, command, args_json, cwd, env_keys_json, status, pid,
           cols, rows, created_at, started_at, ended_at, last_activity_at, backend,
           external_id, transport, agent_session_id, skip_permissions
         ) VALUES (?, ?, ?, '', '[]', ?, '[]', 'exited', NULL, 80, 24, ?, ?, ?, ?, 'direct', NULL, 'structured', ?, 0)`,
      )
      .run('sess-finished-1', 'Old coding chat', 'claude', ctx.projectDir, now - 60_000, now - 60_000, now - 10_000, now - 10_000, 'sdk-conv-resume-99');

    const watch = ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_1,
        pushedAt: now - 5_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: 'sess-finished-1',
        conversationId: 'sdk-conv-resume-99',
        chatId: null,
        chatTitle: 'Old coding chat',
      },
    })!;

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo Resume',
        slug: 'fj-resume',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        skipPermissions: false,
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed'] },
          pushSessionRouting: { enabled: true },
        },
      },
    });
    const { secret, webhook } = createRes.json();

    const body = makeForgejoFailurePayload({ sha: SHA_1, branch: 'main' });
    const hookRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-resume',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, body),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: body,
    });
    expect(hookRes.statusCode).toBe(202);

    const deliveries = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 10 });
    expect(deliveries[0]!.routed_to_pushing_session).toBe(1);
    expect(deliveries[0]!.push_watch_id).toBe(watch.id);
    expect(deliveries[0]!.skip_permissions_enabled).toBe(0);
    expect(deliveries[0]!.session_id).toBeTruthy();

    // Verify SDK query was started with `resume: 'sdk-conv-resume-99'`
    expect(sdkQueryCalls.some((c) => c.options?.resume === 'sdk-conv-resume-99')).toBe(true);
    // And `ci_watches.session_id` was updated to the resumed session ID
    const updatedWatch = ctx.context.ci.tracker.get(watch.id)!;
    expect(updatedWatch.sessionId).toBe(deliveries[0]!.session_id);
  });

  it('enforces all guardrails with accurate fallback reasons (no watch, planner chat, stale push, switched branch, moved on, permission mismatch, retry cap, busy fallback vs queue, and PA-262 MCP block)', async () => {
    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64, MAX_SESSIONS: '50' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch({ failLogs: true }) },
    );
    initGitRepo(ctx.projectDir, 'main');
    ctx.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: 'git-ssh.shifamily.com',
      token: FORGEJO_PAT,
    });

    const createHook = async (
      slug: string,
      opts: {
        skipPermissions?: boolean;
        pushSessionRouting?: Record<string, unknown>;
      } = {},
    ) => {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: authHeaders(ctx.cookie),
        payload: {
          name: `Hook ${slug}`,
          slug,
          cwd: ctx.projectDir,
          agent: 'claude',
          authMode: 'hmac',
          overlapPolicy: 'allow',
          directoryPolicy: 'allow',
          maxConcurrent: 10,
          skipPermissions: opts.skipPermissions ?? false,
          config: {
            type: 'forgejo-actions',
            filter: { buildStates: ['Failed'] },
            ...(opts.pushSessionRouting ? { pushSessionRouting: opts.pushSessionRouting } : {}),
          },
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json() as { secret: string; webhook: { id: string } };
    };

    const sendFj = async (slug: string, secret: string, payloadStr: string) =>
      ctx!.app.inject({
        method: 'POST',
        url: `/api/hooks/${slug}`,
        headers: {
          'content-type': 'application/json',
          'x-forgejo-signature': signHmacHex(secret, payloadStr),
          'x-forgejo-event': 'action_run',
          'x-forgejo-event-type': 'action_run_failure',
        },
        payload: payloadStr,
      });

    // 1. Default off (enabled: false) -> normal behavior, no fallback reason stamped
    const hDefault = await createHook('fj-default-off');
    const rDefault = await sendFj('fj-default-off', hDefault.secret, makeForgejoFailurePayload({ sha: SHA_1, runId: 100 }));
    expect(rDefault.statusCode).toBe(202);
    const dDefault = readWebhookDeliveries(ctx.db, { webhookId: hDefault.webhook.id, limit: 1 })[0]!;
    expect(dDefault.routed_to_pushing_session).toBe(0);
    expect(dDefault.push_routing_fallback_reason).toBeNull();

    // 2. External/human push (no matching watch) -> fallback + best-effort log failure note (still succeeds!)
    const hEnabled = await createHook('fj-guardrails', {
      pushSessionRouting: {
        enabled: true,
        maxAutoFixAttempts: 1,
        maxPushAgeMinutes: 10,
        attachFailureLogs: true,
        whenBusy: 'fallback',
      },
    });
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: '9'.repeat(40), runId: 101 }));
    const dNoWatch = readWebhookDeliveries(ctx.db, { webhookId: hEnabled.webhook.id, limit: 1 })[0]!;
    expect(dNoWatch.routed_to_pushing_session).toBe(0);
    expect(dNoWatch.push_routing_fallback_reason).toContain('No matching agent push found');
    expect(dNoWatch.rendered_prompt).toContain('CI failure logs could not be pre-fetched automatically');

    // 3. Planner chat attribution -> ineligible in v1
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: '8'.repeat(40),
        pushedAt: Date.now() - 1_000,
      },
      attribution: {
        chatKind: 'planner',
        sessionId: null,
        conversationId: null,
        chatId: 'planner-chat-1',
        chatTitle: 'Pocket Agent',
      },
    });
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: '8'.repeat(40), runId: 102 }));
    const dPlanner = readWebhookDeliveries(ctx.db, { webhookId: hEnabled.webhook.id, limit: 1 })[0]!;
    expect(dPlanner.routed_to_pushing_session).toBe(0);
    expect(dPlanner.push_routing_fallback_reason).toContain('Pocket Agent chat');

    // Live interactive pushing session (skipPermissions: false)
    const interactiveSession = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: ctx.projectDir,
      cols: 80,
      rows: 24,
      title: 'Interactive session',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    const interactivePrompts: string[] = [];
    vi.spyOn(interactiveSession, 'prompt').mockImplementation((text: string) => {
      interactivePrompts.push(text);
      return true;
    });

    // 4. Stale push (> maxPushAgeMinutes = 10) -> fallback
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: '7'.repeat(40),
        pushedAt: Date.now() - 20 * 60_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: interactiveSession.id,
        conversationId: 'conv-int',
        chatId: null,
        chatTitle: 'Interactive session',
      },
    });
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: '7'.repeat(40), runId: 103 }));
    const dStale = readWebhookDeliveries(ctx.db, { webhookId: hEnabled.webhook.id, limit: 1 })[0]!;
    expect(dStale.routed_to_pushing_session).toBe(0);
    expect(dStale.push_routing_fallback_reason).toContain('older than 10 minutes');

    // Fresh push attributed to `interactiveSession`
    const freshPushAt = Date.now() - 2_000;
    const freshWatch = ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_2,
        pushedAt: freshPushAt,
      },
      attribution: {
        chatKind: 'session',
        sessionId: interactiveSession.id,
        conversationId: 'conv-int',
        chatId: null,
        chatTitle: 'Interactive session',
      },
    })!;

    // 5. Permission mismatch: unattended webhook (skipPermissions: true) must NOT elevate interactive pushing session!
    const hUnattended = await createHook('fj-unattended', {
      skipPermissions: true,
      pushSessionRouting: { enabled: true },
    });
    await sendFj('fj-unattended', hUnattended.secret, makeForgejoFailurePayload({ sha: SHA_2, runId: 104 }));
    const dPerm = readWebhookDeliveries(ctx.db, { webhookId: hUnattended.webhook.id, limit: 1 })[0]!;
    expect(dPerm.routed_to_pushing_session).toBe(0);
    expect(dPerm.push_routing_fallback_reason).toContain('interactive approvals');
    expect(ctx.context.sessions.find(interactiveSession.id)?.skipPermissionsEnabled).toBe(false);
    expect(interactivePrompts).toHaveLength(0);

    // 6. Switched branch -> fallback
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: SHA_2, branch: 'feat/other', runId: 105 }));
    const dBranch = readWebhookDeliveries(ctx.db, { webhookId: hEnabled.webhook.id, limit: 1 })[0]!;
    expect(dBranch.routed_to_pushing_session).toBe(0);
    expect(dBranch.push_routing_fallback_reason).toContain('branch changed (expected feat/other, got main)');

    // 7. Busy session: whenBusy='fallback' falls back; whenBusy='queue' parks in webhook_deliveries (NOT session_prompt_queue!)
    Object.defineProperty(interactiveSession, 'busy', { configurable: true, get: () => true });
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: SHA_2, branch: 'main', runId: 106 }));
    const dBusyFallback = readWebhookDeliveries(ctx.db, { webhookId: hEnabled.webhook.id, limit: 1 })[0]!;
    expect(dBusyFallback.routed_to_pushing_session).toBe(0);
    expect(dBusyFallback.push_routing_fallback_reason).toContain('whenBusy=fallback');

    const hQueue = await createHook('fj-queue', {
      pushSessionRouting: { enabled: true, whenBusy: 'queue', maxAutoFixAttempts: 2 },
    });
    const rQueued = await sendFj('fj-queue', hQueue.secret, makeForgejoFailurePayload({ sha: SHA_2, branch: 'main', runId: 107 }));
    expect(rQueued.statusCode).toBe(202);
    expect(rQueued.json().status).toBe('queued');
    const dQueued = readWebhookDeliveries(ctx.db, { webhookId: hQueue.webhook.id, limit: 1 })[0]!;
    expect(dQueued.status).toBe('queued');
    expect(dQueued.routed_to_pushing_session).toBe(1);
    // PA-199 invariant: webhook prompt NEVER enters session_prompt_queue!
    expect(readQueuedPrompts(ctx.db)).toHaveLength(0);
    // Cancel queued item cleanly and terminate prior fallback sessions so ctx.projectDir is idle for step 8
    ctx.context.webhooks.clearDeliveries(hQueue.webhook.id);
    for (const s of ctx.context.sessions.list()) {
      if (s.id !== interactiveSession.id && s.status === 'running') {
        ctx.context.sessions.terminate(s.id);
      }
    }
    Object.defineProperty(interactiveSession, 'busy', { configurable: true, get: () => false });

    // 8. Retry cap: first delivery succeeds to pushing session; second hits maxAutoFixAttempts (1/1) -> fallback!
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: SHA_2, branch: 'main', runId: 108 }));
    expect(interactivePrompts).toHaveLength(1);
    interactiveSession.emit('event', 1, { kind: 'turn_complete', isError: false });
    await sendFj('fj-guardrails', hEnabled.secret, makeForgejoFailurePayload({ sha: SHA_2, branch: 'main', runId: 109 }));
    const dCap = readWebhookDeliveries(ctx.db, { webhookId: hEnabled.webhook.id, limit: 1 })[0]!;
    expect(dCap.routed_to_pushing_session).toBe(0);
    expect(dCap.push_routing_fallback_reason).toContain('Auto-fix attempt limit reached (1/1)');

    // 9. Session moved on (newer human prompt after pushedAt) -> fallback
    ctx.context.sessions.recordHumanPromptAt(interactiveSession.id, freshPushAt + 5_000);
    const hMoved = await createHook('fj-moved', {
      pushSessionRouting: { enabled: true, maxAutoFixAttempts: 3 },
    });
    await sendFj('fj-moved', hMoved.secret, makeForgejoFailurePayload({ sha: SHA_2, branch: 'main', runId: 110 }));
    const dMoved = readWebhookDeliveries(ctx.db, { webhookId: hMoved.webhook.id, limit: 1 })[0]!;
    expect(dMoved.routed_to_pushing_session).toBe(0);
    expect(dMoved.push_routing_fallback_reason).toContain('moved on to newer user prompt');

    // 10. Deleted worktree -> fallback
    const tempWorktree = path.join(ctx.workspaceRoot, 'temp-wt-deleted');
    fs.mkdirSync(tempWorktree);
    const wtSess = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: tempWorktree,
      cols: 80,
      rows: 24,
      title: 'Deleted WT session',
      transport: 'structured',
    })) as StructuredSession;
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(tempWorktree, '.git'),
        repoPath: tempWorktree,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_3,
        pushedAt: Date.now() - 1_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: wtSess.id,
        conversationId: 'conv-del-wt',
        chatId: null,
        chatTitle: 'Deleted WT session',
      },
    });
    fs.rmSync(tempWorktree, { recursive: true, force: true });
    await sendFj('fj-moved', hMoved.secret, makeForgejoFailurePayload({ sha: SHA_3, branch: 'main', runId: 111 }));
    const dDeletedWt = readWebhookDeliveries(ctx.db, { webhookId: hMoved.webhook.id, limit: 1 })[0]!;
    expect(dDeletedWt.routed_to_pushing_session).toBe(0);
    expect(dDeletedWt.push_routing_fallback_reason).toContain('worktree no longer exists');

    // 11. PA-262 regression check: MCP principal remains refused (401) on POST /api/ci/agent-builds/:id/send-failure
    const mcpCreated = ctx.context.mcpTokens.mint('ci-test-client', ['read', 'sessions', 'planner']);
    const mcpRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/ci/agent-builds/${freshWatch.id}/send-failure`,
      headers: {
        authorization: `Bearer ${mcpCreated.token}`,
        'content-type': 'application/json',
      },
      payload: {},
    });
    expect(mcpRes.statusCode).toBe(401);
  });

  it('wakes queued whenBusy="queue" deliveries once the pushing session finishes its turn, and falls back if a human repurposed the session while queued', async () => {
    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64, MAX_SESSIONS: '50' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch() },
    );
    initGitRepo(ctx.projectDir, 'main');
    ctx.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: 'git-ssh.shifamily.com',
      token: FORGEJO_PAT,
    });

    const pushingSession = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: ctx.projectDir,
      cols: 80,
      rows: 24,
      title: 'Busy pushing session',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    const deliveredPrompts: string[] = [];
    vi.spyOn(pushingSession, 'prompt').mockImplementation((text: string) => {
      deliveredPrompts.push(text);
      return true;
    });

    let isBusy = true;
    Object.defineProperty(pushingSession, 'busy', { configurable: true, get: () => isBusy });

    const pushAt = Date.now() - 2_000;
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_1,
        pushedAt: pushAt,
      },
      attribution: {
        chatKind: 'session',
        sessionId: pushingSession.id,
        conversationId: 'conv-busy-q',
        chatId: null,
        chatTitle: 'Busy pushing session',
      },
    });

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo Queue Test',
        slug: 'fj-queue-wake',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        overlapPolicy: 'allow',
        maxConcurrent: 10,
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed'] },
          pushSessionRouting: {
            enabled: true,
            maxAutoFixAttempts: 3,
            whenBusy: 'queue',
            attachFailureLogs: true,
          },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { secret, webhook } = createRes.json();

    // 1. Arrive while busy -> parks in webhook_deliveries & surfaces in queuedByTree()
    const body1 = makeForgejoFailurePayload({ sha: SHA_1, branch: 'main', runId: 201 });
    const res1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-queue-wake',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, body1),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: body1,
    });
    expect(res1.statusCode).toBe(202);
    expect(res1.json().status).toBe('queued');
    expect(readQueuedPrompts(ctx.db)).toHaveLength(0);

    const queuedTreeEntries = [...ctx.context.webhooks.queuedByTree().values()].flat();
    expect(queuedTreeEntries).toHaveLength(1);
    expect(queuedTreeEntries[0]!.sessionId).toBe(pushingSession.id);
    expect(queuedTreeEntries[0]!.resumesConversationId).toBe('conv-busy-q');

    // 2. Pushing session finishes turn -> RunQueue wakes delivery and delivers to pushing session!
    isBusy = false;
    pushingSession.emit('busy', false);
    pushingSession.emit('idle');
    await new Promise((r) => setTimeout(r, 80));

    expect(deliveredPrompts).toHaveLength(1);
    expect(deliveredPrompts[0]).toContain(SECRET_LOG_SENTINEL);
    const d1 = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 1 })[0]!;
    expect(d1.routed_to_pushing_session).toBe(1);
    expect(d1.session_id).toBe(pushingSession.id);
    pushingSession.emit('event', 1, { kind: 'turn_complete', isError: false });

    // 3. Second failure arrives while busy, then human sends a newer prompt BEFORE turn ends -> falls back cleanly on wake!
    isBusy = true;
    const body2 = makeForgejoFailurePayload({ sha: SHA_1, branch: 'main', runId: 202 });
    const res2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-queue-wake',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(secret, body2),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: body2,
    });
    expect(res2.statusCode).toBe(202);
    expect(res2.json().status).toBe('queued');

    // Human repurposes session while queued
    ctx.context.sessions.recordHumanPromptAt(pushingSession.id, pushAt + 10_000);
    isBusy = false;
    pushingSession.emit('busy', false);
    pushingSession.emit('idle');
    await new Promise((r) => setTimeout(r, 80));

    // Must NOT deliver to pushingSession; must have fallen back to a fresh webhook session!
    expect(deliveredPrompts).toHaveLength(1);
    const d2 = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 1 })[0]!;
    expect(d2.routed_to_pushing_session).toBe(0);
    expect(d2.push_routing_fallback_reason).toContain('moved on to newer user prompt');
    expect(d2.session_id).not.toBe(pushingSession.id);
  });

  it('enforces the unattended-provider gate (allowUnattended=false) across live, resumable, and recovery branches, and rejects resumable watches with missing session rows', async () => {
    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64, MAX_SESSIONS: '50' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch() },
    );
    initGitRepo(ctx.projectDir, 'main');
    ctx.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: 'git-ssh.shifamily.com',
      token: FORGEJO_PAT,
    });

    // Register a custom Claude provider with allowUnattended: false (default).
    const provRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/custom-claude-providers',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Attended Only Provider',
        providerKind: 'claude-compatible',
        baseUrl: 'https://attended.example.com/anthropic',
        apiKey: 'sk-test-attended-only',
        models: ['claude-sonnet-4-6'],
        defaultModel: 'claude-sonnet-4-6',
        allowUnattended: false,
      },
    });
    expect(provRes.statusCode, provRes.body).toBe(201);
    const prov = provRes.json() as { id: string };
    const attendedAgentId = prov.id;

    // 1. Live pushing session running on the attended-only custom provider.
    const liveAttended = (await ctx.context.sessions.create({
      agent: attendedAgentId,
      cwd: ctx.projectDir,
      cols: 80,
      rows: 24,
      title: 'Attended custom session',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    const livePrompts: string[] = [];
    vi.spyOn(liveAttended, 'prompt').mockImplementation((text: string) => {
      livePrompts.push(text);
      return true;
    });

    const now = Date.now();
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_1,
        pushedAt: now - 2_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: liveAttended.id,
        conversationId: 'conv-att-live',
        chatId: null,
        chatTitle: 'Attended custom session',
      },
    });

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo Unattended Gate',
        slug: 'fj-unattended-gate',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        overlapPolicy: 'allow',
        directoryPolicy: 'allow',
        maxConcurrent: 10,
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed', 'Recovered'] },
          pushSessionRouting: { enabled: true, maxAutoFixAttempts: 3 },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { secret, webhook } = createRes.json();

    const sendEvent = async (payloadStr: string, eventType = 'action_run_failure') =>
      ctx!.app.inject({
        method: 'POST',
        url: '/api/hooks/fj-unattended-gate',
        headers: {
          'content-type': 'application/json',
          'x-forgejo-signature': signHmacHex(secret, payloadStr),
          'x-forgejo-event': 'action_run',
          'x-forgejo-event-type': eventType,
        },
        payload: payloadStr,
      });

    // Live branch must refuse attended-only provider and fall back to normal webhook session.
    await sendEvent(makeForgejoFailurePayload({ sha: SHA_1, branch: 'main', runId: 301 }));
    expect(livePrompts).toHaveLength(0);
    const dLive = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 1 })[0]!;
    expect(dLive.routed_to_pushing_session).toBe(0);
    expect(dLive.push_routing_fallback_reason).toMatch(/third-party provider|only available for sessions you start yourself/i);

    // 2. Resumable (exited) session on the attended-only provider must also be refused.
    ctx.db
      .prepare(
        `INSERT INTO sessions (
           id, title, agent, command, args_json, cwd, env_keys_json, status, pid,
           cols, rows, created_at, started_at, ended_at, last_activity_at, backend,
           external_id, transport, agent_session_id, skip_permissions
         ) VALUES (?, ?, ?, '', '[]', ?, '[]', 'exited', NULL, 80, 24, ?, ?, ?, ?, 'direct', NULL, 'structured', ?, 0)`,
      )
      .run(
        'sess-att-exited',
        'Exited attended chat',
        attendedAgentId,
        ctx.projectDir,
        now - 60_000,
        now - 60_000,
        now - 10_000,
        now - 10_000,
        'sdk-conv-att-exited',
      );
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_2,
        pushedAt: now - 2_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: 'sess-att-exited',
        conversationId: 'sdk-conv-att-exited',
        chatId: null,
        chatTitle: 'Exited attended chat',
      },
    });

    await sendEvent(makeForgejoFailurePayload({ sha: SHA_2, branch: 'main', runId: 302 }));
    expect(sdkQueryCalls.some((c) => c.options?.resume === 'sdk-conv-att-exited')).toBe(false);
    const dResumable = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 1 })[0]!;
    expect(dResumable.routed_to_pushing_session).toBe(0);
    expect(dResumable.push_routing_fallback_reason).toMatch(/third-party provider|only available for sessions you start yourself/i);

    // 3. Recovery branch: terminate prior fallback sessions so ctx.projectDir is idle, enable allowUnattended briefly so a failure routes, then disable allowUnattended before Recovered arrives!
    for (const s of ctx.context.sessions.list()) {
      if (s.id !== liveAttended.id && s.status === 'running') {
        ctx.context.sessions.terminate(s.id);
      }
    }
    const enableRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${prov.id}`,
      headers: authHeaders(ctx.cookie),
      payload: { allowUnattended: true },
    });
    expect(enableRes.statusCode, enableRes.body).toBe(200);

    await sendEvent(makeForgejoFailurePayload({ sha: SHA_1, branch: 'main', runId: 303 }));
    expect(livePrompts).toHaveLength(1);
    liveAttended.emit('event', 1, { kind: 'turn_complete', isError: false });

    // Now revoke allowUnattended before Recovered confirmation arrives
    const disableRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/custom-claude-providers/${prov.id}`,
      headers: authHeaders(ctx.cookie),
      payload: { allowUnattended: false },
    });
    expect(disableRes.statusCode, disableRes.body).toBe(200);

    await sendEvent(
      makeForgejoFailurePayload({
        sha: SHA_1,
        branch: 'main',
        runId: 304,
        event: 'action_run_recover',
        action: 'recover',
        status: 'success',
      }),
      'action_run_recover',
    );
    expect(livePrompts).toHaveLength(1);
    const dRecovery = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 1 })[0]!;
    expect(dRecovery.routed_to_pushing_session).toBe(0);
    expect(dRecovery.push_routing_fallback_reason).toMatch(/third-party provider|only available for sessions you start yourself/i);

    // 4. Resumable watch whose session row is missing from `sessions` falls back instead of guessing `watch.repoPath`.
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git'),
        repoPath: ctx.projectDir,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: SHA_3,
        pushedAt: now - 2_000,
      },
      attribution: {
        chatKind: 'session',
        sessionId: 'sess-missing-row',
        conversationId: 'sdk-conv-missing-row',
        chatId: null,
        chatTitle: 'Pruned session',
      },
    });
    await sendEvent(makeForgejoFailurePayload({ sha: SHA_3, branch: 'main', runId: 305 }));
    const dMissing = readWebhookDeliveries(ctx.db, { webhookId: webhook.id, limit: 1 })[0]!;
    expect(dMissing.routed_to_pushing_session).toBe(0);
    expect(dMissing.push_routing_fallback_reason).toContain('session record was not found');
  });

  it('re-gates queue-wake fallback onto the fallback tree when the push came from a linked worktree and the route folder is busy, and preserves original directoryPolicy', async () => {
    ctx = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64, MAX_SESSIONS: '50' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ciFetch: makeCiFetch() },
    );
    initGitRepo(ctx.projectDir, 'main');
    const linkedWorktree = path.join(ctx.projectDir, '.worktrees', 'feat-push');
    fs.mkdirSync(path.dirname(linkedWorktree), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat/push', linkedWorktree], {
      cwd: ctx.projectDir,
      stdio: 'ignore',
    });

    ctx.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: FORGEJO_URL,
      sshHost: 'git-ssh.shifamily.com',
      token: FORGEJO_PAT,
    });

    // Busy session in the linked worktree (the pushing session)
    const wtSession = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: linkedWorktree,
      cols: 80,
      rows: 24,
      title: 'Linked worktree session',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    const wtPrompts: string[] = [];
    vi.spyOn(wtSession, 'prompt').mockImplementation((text: string) => {
      wtPrompts.push(text);
      return true;
    });
    let wtBusy = true;
    Object.defineProperty(wtSession, 'busy', { configurable: true, get: () => wtBusy });
    Object.defineProperty(wtSession, 'busySince', {
      configurable: true,
      get: () => (wtBusy ? Date.now() - 1_000 : null),
    });

    // Separate busy session occupying the main route directory `ctx.projectDir`
    const mainSession = (await ctx.context.sessions.create({
      agent: 'claude',
      cwd: ctx.projectDir,
      cols: 80,
      rows: 24,
      title: 'Main checkout busy session',
      transport: 'structured',
      skipPermissions: false,
    })) as StructuredSession;
    let mainBusy = true;
    Object.defineProperty(mainSession, 'busy', { configurable: true, get: () => mainBusy });
    Object.defineProperty(mainSession, 'busySince', {
      configurable: true,
      get: () => (mainBusy ? Date.now() - 1_000 : null),
    });

    const pushAt = Date.now() - 2_000;
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git', 'worktrees', 'feat-push'),
        repoPath: linkedWorktree,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'feat/push',
        oldSha: '0'.repeat(40),
        newSha: SHA_1,
        pushedAt: pushAt,
      },
      attribution: {
        chatKind: 'session',
        sessionId: wtSession.id,
        conversationId: 'conv-linked-wt',
        chatId: null,
        chatTitle: 'Linked worktree session',
      },
    });

    // Webhook 1: directoryPolicy: 'queue', worktreeMode: 'none' -> fallback MUST wait on busy main checkout!
    const createQueueHook = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo Linked WT Fallback Queue',
        slug: 'fj-wt-fallback-queue',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        worktreeMode: 'none',
        directoryPolicy: 'queue',
        overlapPolicy: 'allow',
        maxConcurrent: 10,
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed'] },
          pushSessionRouting: {
            enabled: true,
            whenBusy: 'queue',
            attachFailureLogs: false,
          },
        },
      },
    });
    expect(createQueueHook.statusCode).toBe(201);
    const { secret: qSecret, webhook: qHook } = createQueueHook.json();

    const body1 = makeForgejoFailurePayload({ sha: SHA_1, branch: 'feat/push', runId: 401 });
    const res1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-wt-fallback-queue',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(qSecret, body1),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: body1,
    });
    expect(res1.statusCode).toBe(202);
    expect(res1.json().status).toBe('queued');

    // Confirm initially parked on the linked worktree's tree root
    const beforeWake = readWebhookDeliveries(ctx.db, { webhookId: qHook.id, limit: 1 })[0]!;
    expect(beforeWake.queue_key).toBe(linkedWorktree);

    // Human repurposes wtSession while queued, then wtSession finishes!
    ctx.context.sessions.recordHumanPromptAt(wtSession.id, pushAt + 5_000);
    wtBusy = false;
    wtSession.emit('busy', false);
    wtSession.emit('idle');
    await new Promise((r) => setTimeout(r, 80));

    // Must NOT have started concurrently in the busy main checkout! Must be re-parked on `ctx.projectDir`!
    expect(wtPrompts).toHaveLength(0);
    const afterWake = readWebhookDeliveries(ctx.db, { webhookId: qHook.id, limit: 1 })[0]!;
    expect(afterWake.routed_to_pushing_session).toBe(0);
    expect(afterWake.push_routing_fallback_reason).toContain('moved on to newer user prompt');
    expect(afterWake.status).toBe('queued');
    expect(afterWake.queue_key).toBe(ctx.projectDir);
    expect(afterWake.session_id).toBeNull();

    // Now the busy session in `ctx.projectDir` finishes -> the re-parked fallback delivery wakes up and runs!
    mainBusy = false;
    mainSession.emit('busy', false);
    mainSession.emit('idle');
    await new Promise((r) => setTimeout(r, 80));

    const afterMainIdle = readWebhookDeliveries(ctx.db, { webhookId: qHook.id, limit: 1 })[0]!;
    expect(afterMainIdle.status).toBe('running');
    expect(afterMainIdle.cwd).toBe(ctx.projectDir);
    expect(afterMainIdle.session_id).toBeTruthy();
    expect(afterMainIdle.session_id).not.toBe(wtSession.id);
    expect(afterMainIdle.session_id).not.toBe(mainSession.id);

    // Webhook 2: original directoryPolicy: 'allow' MUST be preserved on fallback (runs immediately even when main checkout is busy!)
    const pushAt2 = Date.now() + 20_000;
    wtBusy = true;
    mainBusy = true;
    ctx.context.ci.tracker.recordPush({
      push: {
        gitdir: path.join(ctx.projectDir, '.git', 'worktrees', 'feat-push'),
        repoPath: linkedWorktree,
        remote: 'origin',
        remoteUrl: 'ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'feat/push',
        oldSha: SHA_1,
        newSha: SHA_2,
        pushedAt: pushAt2,
      },
      attribution: {
        chatKind: 'session',
        sessionId: wtSession.id,
        conversationId: 'conv-linked-wt',
        chatId: null,
        chatTitle: 'Linked worktree session',
      },
    });
    const createAllowHook = await ctx.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(ctx.cookie),
      payload: {
        name: 'Forgejo Linked WT Fallback Allow',
        slug: 'fj-wt-fallback-allow',
        cwd: ctx.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        worktreeMode: 'none',
        directoryPolicy: 'allow',
        overlapPolicy: 'allow',
        maxConcurrent: 10,
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed'] },
          pushSessionRouting: {
            enabled: true,
            whenBusy: 'queue',
            attachFailureLogs: false,
          },
        },
      },
    });
    expect(createAllowHook.statusCode).toBe(201);
    const { secret: aSecret, webhook: aHook } = createAllowHook.json();

    const body2 = makeForgejoFailurePayload({ sha: SHA_2, branch: 'feat/push', runId: 402 });
    const res2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-wt-fallback-allow',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-signature': signHmacHex(aSecret, body2),
        'x-forgejo-event': 'action_run',
        'x-forgejo-event-type': 'action_run_failure',
      },
      payload: body2,
    });
    expect(res2.statusCode).toBe(202);
    expect(res2.json().status).toBe('queued');

    // Repurpose wtSession and release wtSession while mainSession is STILL busy
    ctx.context.sessions.recordHumanPromptAt(wtSession.id, pushAt2 + 5_000);
    wtBusy = false;
    wtSession.emit('busy', false);
    wtSession.emit('idle');
    await new Promise((r) => setTimeout(r, 80));

    // Original directoryPolicy='allow' is honoured -> fallback starts immediately despite mainSession being busy!
    const allowAfterWake = readWebhookDeliveries(ctx.db, { webhookId: aHook.id, limit: 1 })[0]!;
    expect(allowAfterWake.routed_to_pushing_session).toBe(0);
    expect(allowAfterWake.status).toBe('running');
    expect(allowAfterWake.session_id).toBeTruthy();
  });
});
