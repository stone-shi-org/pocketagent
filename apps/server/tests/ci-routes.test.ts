import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentBuildsListResponse,
  CiBuildLogsResponse,
  CiConnectionListResponse,
  MCP_SCOPES,
} from '@pocketagent/protocol';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import { authHeaders, createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

const TEST_ENC_KEY_B64 = crypto.randomBytes(32).toString('base64');
const SECRET_BAMBOO_TOKEN = 'bamboo-pat-super-secret-99887766';
const SECRET_NEW_TOKEN = 'bamboo-pat-rotated-secret-11223344';
const SECRET_FORGEJO_TOKEN = 'forgejo-pat-super-secret-55667788';

describe('PA-259: /api/ci/* routes, encryption posture, auth refusals, and secret redaction', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('boots cleanly without POCKETAGENT_SETTINGS_ENC_KEY and refuses saving new CI tokens with 409', async () => {
    t = await createTestApp(); // no POCKETAGENT_SETTINGS_ENC_KEY

    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/ci/connections',
      headers: authHeaders(t.cookie),
    });
    expect(listRes.statusCode).toBe(200);
    const parsed = CiConnectionListResponse.parse(listRes.json());
    expect(parsed).toEqual({ connections: [], encryptionAvailable: false });

    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/ci/connections',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'bamboo',
        label: 'Bamboo',
        baseUrl: 'https://bamboo.example.com',
        token: SECRET_BAMBOO_TOKEN,
      },
    });
    expect(createRes.statusCode).toBe(409);
    expect(createRes.json().error.code).toBe('encryption_unavailable');
    expect(createRes.body).not.toContain(SECRET_BAMBOO_TOKEN);
  });

  it('supports Bamboo & Forgejo (with sshHost) CRUD, write-only tokens, test endpoint, audit logging, and never leaks tokens in responses or logs', async () => {
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(String(chunk)));

    let lastSeenAuthHeader: string | null = null;
    const fakeCiFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      lastSeenAuthHeader = headers.get('authorization');
      if (url === 'https://bamboo.local.shifamily.com/rest/api/latest/info') {
        if (lastSeenAuthHeader === `Bearer ${SECRET_BAMBOO_TOKEN}` || lastSeenAuthHeader === `Bearer ${SECRET_NEW_TOKEN}`) {
          return new Response(
            JSON.stringify({ version: '12.1.8', buildNumber: '120109', state: 'RUNNING' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
      }
      if (url.startsWith('https://bamboo.local.shifamily.com/rest/api/latest/result?')) {
        if (lastSeenAuthHeader !== `Bearer ${SECRET_BAMBOO_TOKEN}` && lastSeenAuthHeader !== `Bearer ${SECRET_NEW_TOKEN}`) {
          return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
        }
        const parsed = new URL(url);
        const lcs = parsed.searchParams.get('lifeCycleState');
        if (lcs && lcs.includes(',')) {
          return new Response(JSON.stringify({ message: 'Invalid lifeCycleState' }), { status: 400 });
        }
        return new Response(JSON.stringify({ results: { result: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://git.shifamily.com/api/v1/version') {
        return new Response(JSON.stringify({ version: '15.0.12+gitea-1.22.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://git.shifamily.com/api/v1/user/repos?limit=1') {
        if (lastSeenAuthHeader === `token ${SECRET_FORGEJO_TOKEN}`) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
      }
      return new Response(JSON.stringify({ results: { result: [] } }), { status: 200 });
    };

    t = await createTestApp(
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
      { ciFetch: fakeCiFetch },
    );

    // Create Bamboo connection
    const createBamboo = await t.app.inject({
      method: 'POST',
      url: '/api/ci/connections',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'bamboo',
        label: 'Bamboo',
        baseUrl: 'https://bamboo.local.shifamily.com/',
        token: SECRET_BAMBOO_TOKEN,
      },
    });
    expect(createBamboo.statusCode).toBe(201);
    const bambooConn = createBamboo.json();
    expect(bambooConn).toMatchObject({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: 'https://bamboo.local.shifamily.com',
      sshHost: null,
      decryptable: true,
    });
    expect(createBamboo.body).not.toContain(SECRET_BAMBOO_TOKEN);
    expect('token' in bambooConn).toBe(false);
    expect('secretCiphertext' in bambooConn).toBe(false);

    // Create Forgejo connection with optional sshHost (PA-258 §1.5)
    const createForgejo = await t.app.inject({
      method: 'POST',
      url: '/api/ci/connections',
      headers: authHeaders(t.cookie),
      payload: {
        kind: 'forgejo',
        label: 'Forgejo',
        baseUrl: 'https://git.shifamily.com',
        sshHost: 'git-ssh.shifamily.com:2222',
        token: SECRET_FORGEJO_TOKEN,
      },
    });
    expect(createForgejo.statusCode).toBe(201);
    const forgejoConn = createForgejo.json();
    expect(forgejoConn).toMatchObject({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: 'https://git.shifamily.com',
      sshHost: 'git-ssh.shifamily.com',
      decryptable: true,
    });
    expect(createForgejo.body).not.toContain(SECRET_FORGEJO_TOKEN);

    // Test Forgejo connection -> 200 ok with Forgejo version & `token <PAT>` auth
    const testForgejoRes = await t.app.inject({
      method: 'POST',
      url: `/api/ci/connections/${forgejoConn.id}/test`,
      headers: authHeaders(t.cookie),
    });
    expect(testForgejoRes.statusCode).toBe(200);
    expect(testForgejoRes.json()).toMatchObject({
      ok: true,
      serverVersion: '15.0.12+gitea-1.22.0',
    });
    expect(lastSeenAuthHeader).toBe(`token ${SECRET_FORGEJO_TOKEN}`);
    expect(testForgejoRes.body).not.toContain(SECRET_FORGEJO_TOKEN);

    // Test Bamboo connection -> 200 ok with server version
    const testRes = await t.app.inject({
      method: 'POST',
      url: `/api/ci/connections/${bambooConn.id}/test`,
      headers: authHeaders(t.cookie),
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json()).toMatchObject({
      ok: true,
      serverVersion: '12.1.8',
    });
    expect(lastSeenAuthHeader).toBe(`Bearer ${SECRET_BAMBOO_TOKEN}`);
    expect(testRes.body).not.toContain(SECRET_BAMBOO_TOKEN);

    // Update label with BLANK token -> preserves stored token!
    const patchBlank = await t.app.inject({
      method: 'PATCH',
      url: `/api/ci/connections/${bambooConn.id}`,
      headers: authHeaders(t.cookie),
      payload: { label: 'Home Bamboo', token: '   ' },
    });
    expect(patchBlank.statusCode).toBe(200);
    expect(patchBlank.json().label).toBe('Home Bamboo');

    const retest = await t.app.inject({
      method: 'POST',
      url: `/api/ci/connections/${bambooConn.id}/test`,
      headers: authHeaders(t.cookie),
    });
    expect(retest.json().ok).toBe(true);
    expect(lastSeenAuthHeader).toBe(`Bearer ${SECRET_BAMBOO_TOKEN}`);

    // Rotate token -> new token used on next test
    const patchRotate = await t.app.inject({
      method: 'PATCH',
      url: `/api/ci/connections/${bambooConn.id}`,
      headers: authHeaders(t.cookie),
      payload: { token: SECRET_NEW_TOKEN },
    });
    expect(patchRotate.statusCode).toBe(200);
    expect(patchRotate.body).not.toContain(SECRET_NEW_TOKEN);

    const retestRotated = await t.app.inject({
      method: 'POST',
      url: `/api/ci/connections/${bambooConn.id}/test`,
      headers: authHeaders(t.cookie),
    });
    expect(retestRotated.json().ok).toBe(true);
    expect(lastSeenAuthHeader).toBe(`Bearer ${SECRET_NEW_TOKEN}`);

    // Delete connection
    const delRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/ci/connections/${bambooConn.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(delRes.statusCode).toBe(204);

    // Check audit logs: mutations logged, ZERO tokens anywhere in log output!
    const allLogs = logChunks.join('');
    expect(allLogs).toContain('ci connection created');
    expect(allLogs).toContain('ci connection updated');
    expect(allLogs).toContain('ci connection deleted');
    expect(allLogs).not.toContain(SECRET_BAMBOO_TOKEN);
    expect(allLogs).not.toContain(SECRET_NEW_TOKEN);
    expect(allLogs).not.toContain(SECRET_FORGEJO_TOKEN);
  });

  it('refuses unauth, pam_, pan_, pax_, master Bearer, and in-process MCP principals; accepts cookie & pah_; excludes from provision & /mcp', async () => {
    t = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64 });

    const pam = t.context.mcpTokens.mint('MCP Client', ['read', 'sessions', 'planner']);
    const pan = t.context.notesMcpAttach.issue('sess-notes', 'Vault');
    const pax = t.context.pageWatchTokens.mint('Extension');
    const hub = t.context.hubCredentials.mint('Test Hub');

    const endpoints: { method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }[] = [
      { method: 'GET', url: '/api/ci/connections' },
      {
        method: 'POST',
        url: '/api/ci/connections',
        payload: { kind: 'bamboo', label: 'B', baseUrl: 'https://b.example', token: 'tok' },
      },
      { method: 'GET', url: '/api/ci/agent-builds' },
      { method: 'POST', url: '/api/ci/agent-builds/seen', payload: {} },
    ];

    for (const ep of endpoints) {
      // Unauthenticated -> 401
      const unauth = await t.app.inject({ method: ep.method, url: ep.url, payload: ep.payload });
      expect(unauth.statusCode, `unauth ${ep.method} ${ep.url}`).toBe(401);

      // pam_, pan_, pax_, master Bearer -> 401
      for (const [label, tok] of [
        ['pam_', pam.token],
        ['pan_', pan.token],
        ['pax_', pax.token],
        ['master', TEST_TOKEN],
      ] as const) {
        const res = await t.app.inject({
          method: ep.method,
          url: ep.url,
          headers: { authorization: `Bearer ${tok}` },
          payload: ep.payload,
        });
        expect(res.statusCode, `${label} ${ep.method} ${ep.url}`).toBe(401);
      }

      // pax_ alongside a valid cookie -> still 401
      const paxCookie = await t.app.inject({
        method: ep.method,
        url: ep.url,
        headers: { cookie: t.cookie, authorization: `Bearer ${pax.token}` },
        payload: ep.payload,
      });
      expect(paxCookie.statusCode, `pax+cookie ${ep.method} ${ep.url}`).toBe(401);

      // In-process MCP principal via InternalApiClient -> 403
      const internalApi = (
        t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
      ).opts.deps.api;
      const mcpRes = await internalApi.request<{ error: { code: string } }>(
        { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
        ep.method,
        ep.url,
        ep.payload,
      );
      expect(mcpRes.status, `in-process MCP ${ep.method} ${ep.url}`).toBe(403);
      expect(mcpRes.body.error.code).toBe('forbidden');
    }

    // Bound Hub credential (`pah_`) -> allowed on both read and write
    const hubCreate = await t.app.inject({
      method: 'POST',
      url: '/api/ci/connections',
      headers: { authorization: `Bearer ${hub.token}` },
      payload: { kind: 'bamboo', label: 'Hub Bamboo', baseUrl: 'https://b.example', token: 'tok-hub' },
    });
    expect(hubCreate.statusCode).toBe(201);

    const hubBuilds = await t.app.inject({
      method: 'GET',
      url: '/api/ci/agent-builds',
      headers: { authorization: `Bearer ${hub.token}` },
    });
    expect(hubBuilds.statusCode).toBe(200);
    expect(AgentBuildsListResponse.parse(hubBuilds.json()).items).toEqual([]);

    // Never in `isAllowedProvisionRoute`
    expect(isAllowedProvisionRoute('GET', '/api/ci/connections')).toBe(false);
    expect(isAllowedProvisionRoute('POST', '/api/ci/connections')).toBe(false);
    expect(isAllowedProvisionRoute('PATCH', '/api/ci/connections/ci-1')).toBe(false);
    expect(isAllowedProvisionRoute('DELETE', '/api/ci/connections/ci-1')).toBe(false);
    expect(isAllowedProvisionRoute('GET', '/api/ci/agent-builds')).toBe(false);
    expect(isAllowedProvisionRoute('POST', '/api/ci/agent-builds/seen')).toBe(false);
  });

  it('streams CI build finish notifications through /api/push/events SSE and supports POST /api/ci/agent-builds/seen', async () => {
    const sha = '45a747746f9f115e7d24d861217a857d9144df7d';
    const fakeCiFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes(`/byChangeset/${sha}`)) {
        return new Response(
          JSON.stringify({
            results: {
              result: [
                {
                  plan: { key: 'PA-PD' },
                  buildResultKey: 'PA-PD-241',
                  buildNumber: 241,
                  vcsRevisionKey: sha,
                  buildStartedTime: '2026-12-10T11:13:15.876-08:00',
                  buildCompletedTime: '2026-12-10T11:23:29.787-08:00',
                  lifeCycleState: 'Finished',
                  buildState: 'Successful',
                  finished: true,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ results: { result: [] } }), { status: 200 });
    };

    t = await createTestApp(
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
      { ciFetch: fakeCiFetch },
    );

    t.context.ci.connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: 'https://bamboo.local.shifamily.com',
      token: 'pat-token',
    });

    const relayedEvents: { title: string; body: string; url: string; tag?: string }[] = [];
    const unsubscribe = t.context.push.subscribeEvents((payload) => {
      relayedEvents.push(payload);
    });

    try {
      const watch = t.context.ci.tracker.recordPush({
        push: {
          gitdir: '/repo/.git',
          repoPath: '/repo',
          remote: 'origin',
          remoteUrl: null,
          branch: 'master',
          oldSha: '0000000000000000000000000000000000000000',
          newSha: sha,
          pushedAt: Date.now(),
        },
        attribution: {
          chatKind: 'session',
          sessionId: 'sess-99',
          conversationId: 'conv-99',
          chatId: null,
          chatTitle: 'Ship CI watch',
        },
      })!;

      await t.context.ci.tracker.pollOnce();

      expect(relayedEvents).toHaveLength(1);
      expect(relayedEvents[0]).toEqual({
        title: 'Build passed · PA-PD-241',
        body: 'master — Ship CI watch',
        url: '/#/s/sess-99',
        tag: `ci-${watch.id}`,
      });

      const beforeSeen = await t.app.inject({
        method: 'GET',
        url: '/api/ci/agent-builds',
        headers: authHeaders(t.cookie),
      });
      expect(beforeSeen.statusCode).toBe(200);
      expect(beforeSeen.json()).toMatchObject({ unseenCount: 1, unseenFailedCount: 0 });
      expect(beforeSeen.json().items[0].unseen).toBe(true);

      const markRes = await t.app.inject({
        method: 'POST',
        url: '/api/ci/agent-builds/seen',
        headers: authHeaders(t.cookie),
        payload: { ids: [watch.id] },
      });
      expect(markRes.statusCode).toBe(200);
      expect(markRes.json()).toEqual({ ok: true, marked: 1 });

      const afterSeen = await t.app.inject({
        method: 'GET',
        url: '/api/ci/agent-builds',
        headers: authHeaders(t.cookie),
      });
      expect(afterSeen.json()).toMatchObject({ unseenCount: 0, unseenFailedCount: 0 });
      expect(afterSeen.json().items[0].unseen).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('nudges BuildTracker on an authenticated inbound forgejo-actions webhook delivery while keeping Forgejo polling authoritative', async () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    let forgejoPolls = 0;

    const fakeCiFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes(`/api/v1/repos/stoneshi/interview-question-bank/actions/runs?head_sha=${sha}`)) {
        forgejoPolls += 1;
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflow_runs: [
              {
                id: 1428,
                index_in_repo: 42,
                workflow_id: 'build-image.yml',
                commit_sha: sha,
                status: 'failure', // Deliberately disagrees with webhook's `success` to prove polling is authoritative!
                started: '2026-12-10T20:00:05Z',
                stopped: '2026-12-10T20:01:05Z',
                duration: 60_000_000_000,
                html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/42',
                title: 'UNTRUSTED_WEBHOOK_NUDGE_TITLE',
                event_payload: '{"commits":[{"message":"UNTRUSTED_MSG"}]}',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
    };

    t = await createTestApp(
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
      { ciFetch: fakeCiFetch },
    );

    t.context.ci.connections.create({
      kind: 'forgejo',
      label: 'Forgejo',
      baseUrl: 'https://git.shifamily.com',
      sshHost: 'git-ssh.shifamily.com',
      token: SECRET_FORGEJO_TOKEN,
    });

    const watch = t.context.ci.tracker.recordPush({
      push: {
        gitdir: '/repo/iqb/.git',
        repoPath: '/repo/iqb',
        remote: 'origin',
        remoteUrl: 'ssh://git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git',
        branch: 'main',
        oldSha: '0'.repeat(40),
        newSha: sha,
        pushedAt: Date.now(),
      },
      attribution: {
        chatKind: 'planner',
        sessionId: null,
        conversationId: null,
        chatId: 'pchat-iqb',
        chatTitle: 'PrepLeet CI fix',
      },
    })!;

    // Create a `forgejo-actions` webhook filtered to Failed-only so a passing
    // webhook delivery is filtered out for agent dispatch yet STILL nudges
    // BuildTracker to re-poll immediately.
    const hookRes = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Forgejo CI nudge test',
        slug: 'fj-ci-nudge',
        cwd: t.projectDir,
        agent: 'claude',
        authMode: 'hmac',
        overlapPolicy: 'allow',
        directoryPolicy: 'allow',
        config: {
          type: 'forgejo-actions',
          filter: { buildStates: ['Failed'] },
        },
      },
    });
    expect(hookRes.statusCode, hookRes.body).toBe(201);
    const webhookSecret: string = hookRes.json().secret;

    const payloadBody = JSON.stringify({
      action: 'success',
      repository: {
        full_name: 'stoneshi/interview-question-bank',
        html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank',
      },
      workflow_run: {
        id: 1428,
        index_in_repo: 42,
        workflow_id: 'build-image.yml',
        commit_sha: sha,
        status: 'success',
        html_url: 'https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/42',
      },
    });

    // 1. Bad signature MUST NOT trigger a poll
    const badSigRes = await t.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-ci-nudge',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'action_run_success',
        'x-forgejo-signature': 'deadbeef',
      },
      payload: payloadBody,
    });
    expect(badSigRes.statusCode).toBe(401);
    expect(forgejoPolls).toBe(0);

    // 2. Valid HMAC signature nudges BuildTracker immediately even though webhook filter drops `Successful`
    const sig = crypto.createHmac('sha256', webhookSecret).update(payloadBody).digest('hex');
    const goodRes = await t.app.inject({
      method: 'POST',
      url: '/api/hooks/fj-ci-nudge',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'action_run_success',
        'x-forgejo-signature': sig,
      },
      payload: payloadBody,
    });
    expect(goodRes.statusCode).toBe(202);
    expect(goodRes.json().status).toBe('filtered');

    // Wait briefly for the async fire-and-forget nudge poll to settle
    for (let i = 0; i < 30 && t.context.ci.tracker.list().items[0]?.state === 'waiting'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(forgejoPolls).toBe(1);
    const updated = t.context.ci.tracker.list().items.find((i) => i.id === watch.id)!;
    // Reflects Forgejo REST API (`failed`), NOT the webhook body's `success`!
    expect(updated.state).toBe('failed');
    expect(updated.primaryBuildKey).toBe('interview-question-bank · build-image.yml #42');
    expect(JSON.stringify(updated)).not.toContain('UNTRUSTED_');
  });

  it('PA-395: GET /api/ci/agent-builds/:id/logs returns bounded sanitized logs with no-store, enforces cookie/pah_ auth, and never logs raw log text or tokens', async () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    const logChunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => logChunks.push(String(chunk)));

    const SECRET_LOG_SENTINEL = 'FAIL src/auth.test.ts: AssertionError expected 200 to be 403';
    const fakeCiFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/rest/api/latest/result/byChangeset/')) {
        return new Response(
          JSON.stringify({
            results: {
              result: [
                {
                  buildResultKey: 'PA-TEST-99',
                  plan: { key: 'PA-TEST', shortName: 'Tests' },
                  buildNumber: 99,
                  lifeCycleState: 'Finished',
                  buildState: 'Failed',
                  buildStartedTime: '2026-12-10T20:00:00.000Z',
                  buildCompletedTime: '2026-12-10T20:01:00.000Z',
                  buildDuration: 60000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/rest/api/latest/result/PA-TEST-99?expand=stages.stage.results.result')) {
        return new Response(
          JSON.stringify({
            stages: {
              stage: [
                {
                  results: {
                    result: [
                      {
                        buildResultKey: 'PA-TEST-JOB1-99',
                        buildState: 'Failed',
                        planName: 'Unit Tests',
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
      if (url.includes('/rest/api/latest/result/PA-TEST-JOB1-99?expand=logEntries')) {
        return new Response(
          JSON.stringify({
            logEntries: {
              size: 400,
              logEntry: [
                { unstyledLog: 'Running vitest suite...' },
                { unstyledLog: '\u001b[31m' + SECRET_LOG_SENTINEL + '\u001b[0m' },
                { unstyledLog: 'Command exited with code 1' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ results: { result: [] } }), { status: 200 });
    };

    t = await createTestApp(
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
      { ciFetch: fakeCiFetch },
    );

    t.context.ci.connections.create({
      kind: 'bamboo',
      label: 'Bamboo',
      baseUrl: 'https://bamboo.local.shifamily.com',
      token: SECRET_BAMBOO_TOKEN,
    });

    const watch = t.context.ci.tracker.recordPush({
      push: {
        gitdir: '/repo/app/.git',
        repoPath: '/repo/app',
        remote: 'origin',
        remoteUrl: 'https://bamboo.local.shifamily.com/repo/app.git',
        branch: 'epic/pa-392',
        oldSha: '0'.repeat(40),
        newSha: sha,
        pushedAt: Date.now(),
      },
      attribution: {
        chatKind: 'session',
        sessionId: 'sess-ci-1',
        conversationId: null,
        chatId: null,
        chatTitle: 'Fix CI failure',
      },
    })!;

    await t.context.ci.tracker.pollOnce();

    const logsUrl = `/api/ci/agent-builds/${encodeURIComponent(watch.id)}/logs`;

    // 1. Cookie session -> 200, Cache-Control: no-store, ANSI stripped via sanitizeUntrustedText
    const cookieRes = await t.app.inject({
      method: 'GET',
      url: logsUrl,
      headers: authHeaders(t.cookie),
    });
    expect(cookieRes.statusCode, cookieRes.body).toBe(200);
    expect(cookieRes.headers['cache-control']).toBe('no-store');
    const parsed = CiBuildLogsResponse.parse(cookieRes.json());
    expect(parsed.watchId).toBe(watch.id);
    expect(parsed.buildKey).toBe('PA-TEST-99');
    expect(parsed.jobs).toEqual(['PA-TEST-JOB1-99 (Unit Tests)']);
    expect(parsed.logs).toContain(SECRET_LOG_SENTINEL);
    expect(parsed.logs).not.toContain('\u001b');
    expect(parsed.truncated).toBe(true);
    expect(parsed.lineCount).toBe(3);

    // 2. Bound Hub `pah_` credential -> 200 with Cache-Control: no-store
    const hub = t.context.hubCredentials.mint('Test Hub');
    const hubRes = await t.app.inject({
      method: 'GET',
      url: `${logsUrl}?maxLines=2`,
      headers: { authorization: `Bearer ${hub.token}` },
    });
    expect(hubRes.statusCode).toBe(200);
    expect(hubRes.headers['cache-control']).toBe('no-store');
    const hubParsed = CiBuildLogsResponse.parse(hubRes.json());
    expect(hubParsed.lineCount).toBe(2);
    expect(hubParsed.truncated).toBe(true);

    // 3. Unauthenticated & external tokens -> 401
    const unauth = await t.app.inject({ method: 'GET', url: logsUrl });
    expect(unauth.statusCode).toBe(401);

    const pam = t.context.mcpTokens.mint('MCP Client', [...MCP_SCOPES]);
    const pan = t.context.notesMcpAttach.issue('sess-ci-1', 'Vault');
    const pax = t.context.pageWatchTokens.mint('Extension');
    for (const tok of [pam.token, pan.token, pax.token, 'phm_0123456789abcdef', TEST_TOKEN]) {
      const res = await t.app.inject({
        method: 'GET',
        url: logsUrl,
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.statusCode).toBe(401);
    }

    // 4. In-process MCP principal (`InternalApiClient`) -> 403
    const internalApi = (
      t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpRes = await internalApi.request<{ error: { code: string } }>(
      { id: 'mcp-1', label: 'MCP Client', scopes: [...MCP_SCOPES] },
      'GET',
      logsUrl,
    );
    expect(mcpRes.status).toBe(403);
    expect(isAllowedProvisionRoute('GET', logsUrl)).toBe(false);

    // 5. Invalid maxLines -> 400; missing watch -> 404
    const badMax = await t.app.inject({
      method: 'GET',
      url: `${logsUrl}?maxLines=abc`,
      headers: authHeaders(t.cookie),
    });
    expect(badMax.statusCode).toBe(400);
    expect(badMax.headers['cache-control']).toBe('no-store');

    const missing = await t.app.inject({
      method: 'GET',
      url: '/api/ci/agent-builds/no-such-watch/logs',
      headers: authHeaders(t.cookie),
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');

    // 6. Neither raw log text nor Bamboo PAT ever appear in server logs
    const allLogs = logChunks.join('');
    expect(allLogs).not.toContain(SECRET_LOG_SENTINEL);
    expect(allLogs).not.toContain(SECRET_BAMBOO_TOKEN);
  });
});
