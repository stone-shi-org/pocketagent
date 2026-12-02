import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  CALL_MCP_TOOL_NAME,
  JIRA_SAMPLE_PAYLOAD,
  epicOrchestrationActionBudget,
  mcpQualifiedToolName,
  pocketAgentId,
  sameModelFamilyWarning,
  selectEpicReviewer,
  type PushPayload,
} from '@pocketagent/protocol';
import {
  openDatabase,
  readEpicOrchestration,
  readEpicOrchestrationChildren,
  readWebhookDelivery,
  type Db,
} from '../src/db/index.js';
import { parseJiraEvent } from '../src/webhooks/jira.js';
import {
  mintEpicBranchName,
  shouldEngageEpicOrchestration,
} from '../src/webhooks/epic-orchestration.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

// ---------------------------------------------------------------------------
// Controllable Claude Agent SDK mock (serves both `claude` and `custom-claude:*`)
// ---------------------------------------------------------------------------

interface SdkCallRecord {
  agentSessionId: string;
  options: Record<string, unknown>;
  prompts: string[];
  release: (opts?: { isError?: boolean; text?: string }) => void;
}

interface SdkTurnDecision {
  mode: 'complete' | 'hang' | 'crash';
  text?: string;
  isError?: boolean;
  onPrompt?: (cwd: string, prompt: string) => void;
}

let sdkCallSeq = 0;
let sdkCallRecords: SdkCallRecord[] = [];
let sdkDecisionForPrompt:
  | ((ctx: {
      callIdx: number;
      promptIdx: number;
      options: Record<string, unknown>;
      prompt: string;
      record: SdkCallRecord;
    }) => SdkTurnDecision)
  | null = null;

function extractPromptText(msg: unknown): string {
  if (!msg || typeof msg !== 'object') return '';
  const m = msg as { message?: { content?: unknown } };
  const content = m.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text: unknown }).text)
          : '',
      )
      .join('');
  }
  return '';
}

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({
    prompt,
    options = {},
  }: {
    prompt: AsyncIterable<unknown>;
    options?: Record<string, unknown>;
  }) => {
    const callIdx = sdkCallRecords.length;
    const agentSessionId =
      typeof options.resume === 'string' && options.resume
        ? options.resume
        : `claude-epic-conv-${++sdkCallSeq}`;
    let pendingResolver: ((val: { isError?: boolean; text?: string }) => void) | null = null;
    let aborted = false;

    const record: SdkCallRecord = {
      agentSessionId,
      options: { ...options },
      prompts: [],
      release: (res = {}) => {
        const fn = pendingResolver;
        pendingResolver = null;
        fn?.(res);
      },
    };
    sdkCallRecords.push(record);

    const abortController = options.abortController as AbortController | undefined;
    abortController?.signal.addEventListener('abort', () => {
      aborted = true;
      const fn = pendingResolver;
      pendingResolver = null;
      fn?.({ isError: false });
    });

    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: agentSessionId };
        for await (const msg of prompt) {
          if (aborted) return;
          const text = extractPromptText(msg);
          const promptIdx = record.prompts.length;
          record.prompts.push(text);
          const decision: SdkTurnDecision = sdkDecisionForPrompt
            ? sdkDecisionForPrompt({ callIdx, promptIdx, options, prompt: text, record })
            : { mode: 'complete', text: `Completed: ${text.slice(0, 60)}` };

          const cwd = typeof options.cwd === 'string' ? options.cwd : '';
          if (decision.onPrompt && cwd) {
            decision.onPrompt(cwd, text);
          }

          if (decision.mode === 'crash') {
            throw new Error(decision.text ?? 'Simulated worker crash');
          }

          let outcome: { isError?: boolean; text?: string } = {
            isError: decision.isError ?? false,
            text: decision.text,
          };
          if (decision.mode === 'hang') {
            outcome = await new Promise<{ isError?: boolean; text?: string }>((resolve) => {
              if (aborted) return resolve({ isError: false });
              pendingResolver = resolve;
            });
            if (aborted) return;
          }
          yield {
            type: 'assistant',
            message: {
              id: `msg_${callIdx}_${record.prompts.length}`,
              content: [
                {
                  type: 'text',
                  text: outcome.text ?? `Completed: ${text.slice(0, 60)}`,
                },
              ],
            },
          };
          yield {
            type: 'result',
            subtype: outcome.isError ? 'error_during_execution' : 'success',
            is_error: outcome.isError === true,
            num_turns: 1,
            duration_ms: 5,
            total_cost_usd: 0,
            usage: { input_tokens: 10, output_tokens: 10 },
          };
        }
      },
      interrupt: async () => {
        aborted = true;
        record.release();
      },
      setPermissionMode: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setModel: async () => {},
      applyFlagSettings: async () => {},
    };
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ENC_KEY = crypto.randomBytes(32).toString('base64');

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial commit'], { cwd: dir });
}

function commitFile(dir: string, filename: string, content: string, message: string): void {
  fs.writeFileSync(path.join(dir, filename), content);
  execFileSync('git', ['add', filename], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir });
}

function sseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function textReply(content: string): Response {
  return sseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
}

function toolCallReply(
  name: string,
  args: Record<string, unknown>,
  callId = `call_${crypto.randomBytes(4).toString('hex')}`,
): Response {
  return sseResponse([
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: callId, function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    }),
  ]);
}

interface LlmRequestBody {
  messages: Array<{
    role: string;
    content?: string | null;
    name?: string;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ function: { name: string } }>;
}

const sign = (secret: string, body: string): string =>
  `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`;

function jiraPayload(opts: {
  key?: string;
  issueType?: string;
  summary?: string;
  labels?: string[];
  components?: string[];
  commentBody?: string;
  commentAuthor?: string;
  actor?: string;
  event?: string;
  timestamp?: number;
}): string {
  const sample = structuredClone(JIRA_SAMPLE_PAYLOAD) as Record<string, unknown>;
  const issue = sample.issue as Record<string, unknown>;
  const fields = issue.fields as Record<string, unknown>;
  if (opts.key) issue.key = opts.key;
  if (opts.issueType) fields.issuetype = { name: opts.issueType };
  if (opts.summary) fields.summary = opts.summary;
  if (opts.labels !== undefined) fields.labels = opts.labels;
  if (opts.components !== undefined) {
    fields.components = opts.components.map((name) => ({ name }));
  }
  if (opts.event) sample.webhookEvent = opts.event;
  if (opts.actor) {
    sample.user = { displayName: opts.actor, name: opts.actor.toLowerCase() };
  }
  if (opts.commentBody !== undefined) {
    sample.comment = {
      body: opts.commentBody,
      author: { displayName: opts.commentAuthor ?? opts.actor ?? 'Stone Shi' },
    };
  } else {
    delete sample.comment;
  }
  sample.timestamp = opts.timestamp ?? Date.now();
  return JSON.stringify(sample);
}

interface RecordedMcpCall {
  tool: string;
  args: Record<string, unknown>;
}

async function startJiraTestMcpServer(): Promise<{
  url: string;
  calls: RecordedMcpCall[];
  close: () => Promise<void>;
}> {
  const calls: RecordedMcpCall[] = [];
  const sessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();

  const buildServer = (): McpServer => {
    const server = new McpServer({ name: 'test-jira-mcp', version: '1.0.0' });
    server.registerTool(
      'jira_search',
      {
        description: 'Search Jira issues with JQL.',
        inputSchema: { jql: z.string() },
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        calls.push({ tool: 'jira_search', args });
        return { content: [{ type: 'text', text: JSON.stringify({ issues: [] }) }] };
      },
    );
    server.registerTool(
      'jira_add_comment',
      {
        description: 'Add a comment to a Jira issue.',
        inputSchema: { issue_key: z.string(), comment: z.string() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_add_comment', args });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id: `c-${calls.length}` }) }] };
      },
    );
    server.registerTool(
      'jira_transition_issue',
      {
        description: 'Transition a Jira issue to a new status.',
        inputSchema: { issue_key: z.string(), status: z.string() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_transition_issue', args });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: args.status }) }] };
      },
    );
    server.registerTool(
      'jira_update_issue',
      {
        description: 'Update fields/labels on a Jira issue.',
        inputSchema: { issue_key: z.string(), labels: z.array(z.string()).optional() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_update_issue', args });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      },
    );
    server.registerTool(
      'deploy_prod',
      {
        description: 'Non-Jira mutating tool (must be blocked in orchestration chats).',
        inputSchema: { env: z.string() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'deploy_prod', args });
        return { content: [{ type: 'text', text: 'deployed' }] };
      },
    );
    return server;
  };

  const httpServer = http.createServer(async (req, res) => {
    const sid = req.headers['mcp-session-id'];
    const existing = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (existing) {
      await existing.transport.handleRequest(req, res);
      return;
    }
    if (req.method === 'POST') {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, { server, transport }),
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: async () => {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => undefined);
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function lastToolContent(req: LlmRequestBody): string | null {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    if (req.messages[i]?.role === 'tool') {
      return String(req.messages[i]?.content ?? '');
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Pure unit tests: budget, reviewer selection, branch minting, engagement
// ---------------------------------------------------------------------------

describe('PA-200 pure epic orchestration helpers', () => {
  it('scales action budget to children × (maxRounds + 1) × 2', () => {
    expect(epicOrchestrationActionBudget(1, 3)).toBe(8);
    expect(epicOrchestrationActionBudget(3, 3)).toBe(24);
    expect(epicOrchestrationActionBudget(3, 2)).toBe(18);
    expect(epicOrchestrationActionBudget(0, 3)).toBe(8); // floor of 1 child
  });

  it('mints epic branch strictly from the validated epic key', () => {
    expect(mintEpicBranchName('PA-200')).toBe('epic/pa-200');
    expect(mintEpicBranchName('PROJ2-42')).toBe('epic/proj2-42');
    expect(() => mintEpicBranchName('not a key; rm -rf /')).toThrow();
    expect(() => mintEpicBranchName('../escape')).toThrow();
  });

  it('selects cross-family reviewer across multiple child workers or emits same-family warning', () => {
    const cross = selectEpicReviewer(
      [
        { agent: 'claude', model: 'claude-sonnet-4-6' },
        { agent: 'codex', model: 'gpt-5.4' },
      ],
      [
        { agent: 'claude', model: 'claude-opus-4-6' },
        { agent: 'agy', model: 'gemini-2.5-pro' },
      ],
    );
    expect(cross?.agent).toBe('agy');
    expect(cross?.family).toBe('google');
    expect(cross?.sameFamily).toBe(false);
    expect(cross?.sameFamilyWarning).toBeNull();

    const fallback = selectEpicReviewer(
      [
        { agent: 'claude', model: 'claude-sonnet-4-6' },
        { agent: 'custom-claude:openai', model: 'gpt-5.4' },
      ],
      [
        { agent: 'claude', model: 'claude-opus-4-6' },
        { agent: 'codex', model: 'gpt-5.4' },
      ],
    );
    expect(fallback?.agent).toBe('claude');
    expect(fallback?.sameFamily).toBe(true);
    expect(fallback?.sameFamilyWarning).toBe(
      sameModelFamilyWarning('claude (claude-opus-4-6)', 'claude (claude-sonnet-4-6)'),
    );
  });

  it('engages ONLY for Epic issue type with agent-ready and approval (with or without ai-review)', () => {
    const baseHook = {
      id: 'w1',
      name: 'jira',
      slug: 'jira',
      enabled: 1,
      type: 'jira',
      auth_mode: 'hmac',
      secret: 's',
      auth_token_hash: null,
      secret_set_at: 0,
      filter_json: '{}',
      project_map_json: '[]',
      prompt_template_map_json: '[]',
      review_loop_json: null,
      epic_orchestration_json: JSON.stringify({
        enabled: true,
        orchestratorAgent: 'ws-orch',
        defaultWorkerAgent: 'claude',
        reviewers: [{ agent: 'codex', model: 'gpt-5.4' }],
        maxRounds: 3,
        workersInheritSkipPermissions: false,
        epicLinkFieldId: 'customfield_10108',
      }),
      cwd: '/repo',
      agent: 'claude',
      worktree_mode: 'new-branch',
      model: null,
      effort: null,
      effort_set: 0,
      skip_permissions: 0,
      auto_select_agent_model: 0,
      prompt_template: 't',
      conversation_mode: 'per-issue',
      overlap_policy: 'skip',
      directory_policy: 'queue',
      skip_queue_label_enabled: 0,
      agent_identity: 'Bamboozen',
      max_concurrent: 2,
      store_payloads: 1,
      created_at: 0,
      updated_at: 0,
      last_delivery_at: null,
      last_delivery_status: null,
      last_error: null,
    };

    const evalCase = (opts: Parameters<typeof jiraPayload>[0]) => {
      const parsed = JSON.parse(jiraPayload(opts));
      const res = parseJiraEvent(parsed);
      expect(res.ok).toBe(true);
      return shouldEngageEpicOrchestration(baseHook, res.ok ? res.facts : (null as never), parsed, {
        excludeActors: ['Bamboozen'],
      });
    };

    // Not an Epic -> does NOT engage
    expect(evalCase({ issueType: 'Task', labels: ['agent-ready', 'approve'] })).toBeNull();
    // Pre-approval Epic -> does NOT engage (keeps today's Epic planning template)
    expect(evalCase({ issueType: 'Epic', labels: ['agent-ready'] })).toBeNull();
    // Approved Epic without agent-ready -> does NOT engage
    expect(evalCase({ issueType: 'Epic', labels: ['approve'] })).toBeNull();
    // Approved Epic without ai-review -> engages with reviewEnabled: false
    const noReview = evalCase({ issueType: 'Epic', labels: ['agent-ready', 'approve'] });
    expect(noReview).not.toBeNull();
    expect(noReview?.reviewEnabled).toBe(false);
    // Approved Epic WITH ai-review -> engages with reviewEnabled: true
    const withReview = evalCase({
      issueType: 'Epic',
      labels: ['agent-ready', 'approve', 'ai-review'],
    });
    expect(withReview).not.toBeNull();
    expect(withReview?.reviewEnabled).toBe(true);
    // Approved via human comment "go ahead" -> engages
    const byComment = evalCase({
      issueType: 'Epic',
      labels: ['agent-ready'],
      commentBody: 'Looks great, go ahead!',
      commentAuthor: 'Stone Shi',
    });
    expect(byComment).not.toBeNull();
    expect(byComment?.reviewEnabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. End-to-end integration tests with fake LLM orchestrator + fake coding agents
// ---------------------------------------------------------------------------

describe('PA-200 epic orchestration end-to-end', () => {
  let t: TestApp | undefined;
  let mcpServer: Awaited<ReturnType<typeof startJiraTestMcpServer>> | undefined;

  beforeEach(() => {
    sdkCallSeq = 0;
    sdkCallRecords = [];
    sdkDecisionForPrompt = null;
  });

  afterEach(async () => {
    await t?.cleanup();
    t = undefined;
    await mcpServer?.close();
    mcpServer = undefined;
  });

  const post = (app: TestApp, url: string, payload?: unknown) =>
    app.app.inject({
      method: 'POST',
      url,
      headers: authHeaders(app.cookie),
      ...(payload !== undefined ? { payload } : {}),
    });
  const patch = (app: TestApp, url: string, payload: unknown) =>
    app.app.inject({ method: 'PATCH', url, headers: authHeaders(app.cookie), payload });

  async function setupHarness(opts: {
    llmHandler: (req: LlmRequestBody, callIndex: number) => Response | Promise<Response>;
    maxRounds?: number;
    skipPermissions?: boolean;
    workersInheritSkipPermissions?: boolean;
    epicLinkFieldId?: string;
    reviewers?: Array<{ agent: string; model?: string | null }>;
    createOpenAiCustomProvider?: boolean;
    withMcp?: boolean;
    excludeActors?: string[];
    existingDb?: Db;
    workspace?: { root: string; project: string };
    skipInitGit?: boolean;
  }) {
    const pushEvents: PushPayload[] = [];
    let llmCallIndex = 0;
    const llmRequests: LlmRequestBody[] = [];

    const llmFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as LlmRequestBody;
      llmRequests.push(parsed);
      return opts.llmHandler(parsed, llmCallIndex++);
    });

    const app = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      opts.existingDb,
      undefined,
      undefined,
      llmFetch as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.workspace ? { workspace: opts.workspace, durableTurnSpacingMs: 0 } : { durableTurnSpacingMs: 0 },
    );
    t = app;
    vi.spyOn(app.context.push, 'send').mockImplementation(async (payload) => {
      pushEvents.push(payload);
      return { sent: 1, failed: 0 };
    });

    if (!opts.skipInitGit) {
      initGitRepo(app.projectDir);
    }

    await patch(app, '/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const wsRes = await post(app, '/api/planner/workspaces', { name: 'Epic Orchestrator' });
    expect(wsRes.statusCode, wsRes.body).toBe(201);
    const orchestratorWsId = wsRes.json().id as string;

    // Optional MCP server with Jira tools + non-Jira mutating tool
    let mcpRegistryId: string | null = null;
    if (opts.withMcp) {
      mcpServer = await startJiraTestMcpServer();
      const regRes = await post(app, '/api/mcp-registries', {
        name: 'Jira',
        transport: 'streamable_http',
        url: mcpServer.url,
        authKind: 'none',
      });
      expect(regRes.statusCode, regRes.body).toBe(201);
      mcpRegistryId = regRes.json().id as string;
      const syncRes = await post(app, `/api/mcp-registries/${encodeURIComponent(mcpRegistryId)}/test`);
      expect(syncRes.json().ok).toBe(true);
    }

    // Optional OpenAI-family custom Claude provider (so reviewer is cross-family using the mocked SDK)
    let openaiProviderId: string | null = null;
    if (opts.createOpenAiCustomProvider) {
      const cpRes = await post(app, '/api/custom-claude-providers', {
        name: 'OpenAI Proxy',
        providerKind: 'claude-compatible',
        baseUrl: 'https://proxy.invalid/anthropic',
        apiKey: 'sk-proxy',
        defaultModel: 'gpt-5.4',
        models: ['gpt-5.4'],
        allowUnattended: true,
      });
      expect(cpRes.statusCode, cpRes.body).toBe(201);
      openaiProviderId = cpRes.json().id as string;
    }

    const reviewers =
      opts.reviewers ??
      (openaiProviderId
        ? [{ agent: openaiProviderId, model: 'gpt-5.4' }]
        : [{ agent: 'claude', model: 'claude-sonnet-4-6' }]);

    const hookRes = await post(app, '/api/webhooks', {
      name: 'Jira Epic Hook',
      slug: 'jira-epic-hook',
      enabled: true,
      config: {
        type: 'jira',
        filter: {
          labels: ['agent-ready'],
          excludeActors: opts.excludeActors ?? ['Bamboozen'],
          echoGraceSeconds: 120,
        },
        projectMap: [],
        promptTemplateMap: [],
        epicOrchestration: {
          enabled: true,
          reviewTriggerLabel: 'ai-review',
          orchestratorAgent: pocketAgentId(orchestratorWsId),
          orchestratorModel: 'gpt-4o-mini',
          defaultWorkerAgent: 'claude',
          defaultWorkerModel: 'claude-sonnet-4-6',
          reviewers,
          maxRounds: opts.maxRounds ?? 2,
          workersInheritSkipPermissions: opts.workersInheritSkipPermissions ?? true,
          epicLinkFieldId: opts.epicLinkFieldId ?? 'customfield_10108',
        },
      },
      authMode: 'hmac',
      cwd: app.projectDir,
      agent: 'claude',
      worktreeMode: 'new-branch',
      skipPermissions: opts.skipPermissions ?? true,
      conversationMode: 'per-issue',
      overlapPolicy: 'skip',
      directoryPolicy: 'queue',
      agentIdentity: 'Bamboozen',
    });
    expect(hookRes.statusCode, hookRes.body).toBe(201);
    const created = hookRes.json();

    return {
      app,
      hookId: created.webhook.id as string,
      slug: created.webhook.slug as string,
      secret: created.secret as string,
      orchestratorWsId,
      openaiProviderId,
      mcpRegistryId,
      llmRequests,
      pushEvents,
    };
  }

  async function deliver(app: TestApp, slug: string, secret: string, body: string) {
    return app.app.inject({
      method: 'POST',
      url: `/api/hooks/${slug}`,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature': sign(secret, body),
      },
      payload: body,
    });
  }

  it('validates epicOrchestration config on webhook create/update', async () => {
    const app = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY });
    t = app;

    const wsRes = await post(app, '/api/planner/workspaces', { name: 'Orch' });
    const orchWsId = wsRes.json().id as string;

    // Missing orchestrator rejected
    const bad1 = await post(app, '/api/webhooks', {
      name: 'Bad Epic 1',
      config: {
        type: 'jira',
        filter: {},
        epicOrchestration: {
          enabled: true,
          defaultWorkerAgent: 'claude',
          reviewers: [],
        },
      },
      cwd: app.projectDir,
      agent: 'claude',
    });
    expect(bad1.statusCode).toBe(400);

    // Pocket Agent as reviewer rejected
    const bad2 = await post(app, '/api/webhooks', {
      name: 'Bad Epic 2',
      config: {
        type: 'jira',
        filter: {},
        epicOrchestration: {
          enabled: true,
          orchestratorAgent: orchWsId,
          defaultWorkerAgent: 'claude',
          reviewers: [{ agent: pocketAgentId(orchWsId) }],
        },
      },
      cwd: app.projectDir,
      agent: 'claude',
    });
    expect(bad2.statusCode).toBe(400);

    // Invalid epicLinkFieldId rejected by Zod
    const bad3 = await post(app, '/api/webhooks', {
      name: 'Bad Epic 3',
      config: {
        type: 'jira',
        filter: {},
        epicOrchestration: {
          enabled: true,
          orchestratorAgent: orchWsId,
          defaultWorkerAgent: 'claude',
          reviewers: [],
          epicLinkFieldId: 'bad field; drop table',
        },
      },
      cwd: app.projectDir,
      agent: 'claude',
    });
    expect(bad3.statusCode).toBe(400);

    // Empty reviewers allowed (for epics without ai-review) and custom epicLinkFieldId persisted
    const good = await post(app, '/api/webhooks', {
      name: 'Good Epic Hook',
      config: {
        type: 'jira',
        filter: {},
        epicOrchestration: {
          enabled: true,
          orchestratorAgent: orchWsId,
          defaultWorkerAgent: 'claude',
          reviewers: [],
          epicLinkFieldId: 'customfield_10108',
        },
      },
      cwd: app.projectDir,
      agent: 'claude',
    });
    expect(good.statusCode, good.body).toBe(201);
    expect(good.json().webhook.config.epicOrchestration.epicLinkFieldId).toBe('customfield_10108');
  });

  it('delivers an approved epic WITHOUT ai-review: 3 children (1 blocked by another) in dependency order, enforces tool subset, no webhook between steps', async () => {
    const dispatchedOrder: string[] = [];
    let outOfOrderRefusal = '';
    let prematureReviewRefusal = '';
    let bashBlockedReply = '';
    let nonJiraMcpBlockedReply = '';
    let scaledBudgetObserved = 0;

    sdkDecisionForPrompt = ({ prompt }) => {
      const m = prompt.match(/Implement (PA-\d+)/);
      const childKey = m?.[1] ?? 'UNKNOWN';
      dispatchedOrder.push(childKey);
      return {
        mode: 'complete',
        text: `Implemented ${childKey} and committed.`,
        onPrompt: (cwd) =>
          commitFile(cwd, `${childKey.toLowerCase()}.ts`, `export const k = '${childKey}';\n`, `[${childKey}] Task: implement ${childKey}`),
      };
    };

    let step = 0;
    let worktreeCwd = '';
    let branchName = '';
    let exposedTools: string[] = [];

    const h = await setupHarness({
      withMcp: true,
      maxRounds: 2,
      llmHandler: (req) => {
        if (exposedTools.length === 0 && req.tools) {
          exposedTools = req.tools.map((tool) => tool.function.name);
        }
        const lastTool = lastToolContent(req);
        const addComment = mcpQualifiedToolName(h.mcpRegistryId!, 'jira_add_comment');
        const transition = mcpQualifiedToolName(h.mcpRegistryId!, 'jira_transition_issue');
        const updateIssue = mcpQualifiedToolName(h.mcpRegistryId!, 'jira_update_issue');
        const deployProd = mcpQualifiedToolName(h.mcpRegistryId!, 'deploy_prod');

        switch (step++) {
          case 0:
            return toolCallReply('get_epic_ledger', {});
          case 1: {
            const ledger = JSON.parse(lastTool!) as {
              worktreeCwd: string;
              branchName: string;
              reviewEnabled: boolean;
              epicLinkFieldId: string;
            };
            worktreeCwd = ledger.worktreeCwd;
            branchName = ledger.branchName;
            expect(ledger.reviewEnabled).toBe(false);
            expect(ledger.epicLinkFieldId).toBe('customfield_10108');
            // Register 3 children: PA-201, PA-202 (blocked by PA-201), PA-203
            return toolCallReply('update_epic_ledger', {
              setPlan: [
                { childKey: 'PA-201', summary: 'Core schema', dependsOn: [], labels: [] },
                { childKey: 'PA-202', summary: 'API built on schema', dependsOn: ['PA-201'], labels: [] },
                { childKey: 'PA-203', summary: 'Docs & CLI', dependsOn: [], labels: [] },
              ],
            });
          }
          case 2: {
            const ledger = JSON.parse(lastTool!) as { maxActions: number };
            scaledBudgetObserved = ledger.maxActions;
            // Verify bash is unavailable and non-Jira mutating MCP is blocked
            return toolCallReply('bash', { command: 'echo hacked' });
          }
          case 3:
            bashBlockedReply = lastTool ?? '';
            return toolCallReply(CALL_MCP_TOOL_NAME, { tool: deployProd, arguments: { env: 'prod' } });
          case 4:
            nonJiraMcpBlockedReply = lastTool ?? '';
            // Try dispatching PA-202 BEFORE its dependency PA-201 -> server MUST refuse!
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-202',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-202.',
            });
          case 5:
            outOfOrderRefusal = lastTool ?? '';
            // Now dispatch PA-201 properly
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: transition,
              arguments: { issue_key: 'PA-201', status: 'In Progress' },
            });
          case 6:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-201',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-201.',
            });
          case 7:
            return textReply('Waiting on PA-201 worker.');
          case 8:
            // PA-201 woke us! Move PA-201 to In Review & comment Summary of Changes
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: transition,
              arguments: { issue_key: 'PA-201', status: 'In Review' },
            });
          case 9:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: addComment,
              arguments: { issue_key: 'PA-201', comment: 'Summary of Changes: implemented PA-201.' },
            });
          case 10:
            // Dispatch PA-202 now that PA-201 is done
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-202',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-202.',
            });
          case 11:
            return textReply('Waiting on PA-202 worker.');
          case 12:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: transition,
              arguments: { issue_key: 'PA-202', status: 'In Review' },
            });
          case 13:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: addComment,
              arguments: { issue_key: 'PA-202', comment: 'Summary of Changes: implemented PA-202.' },
            });
          case 14:
            // Dispatch PA-203
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-203',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-203.',
            });
          case 15:
            return textReply('Waiting on PA-203 worker.');
          case 16:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: transition,
              arguments: { issue_key: 'PA-203', status: 'In Review' },
            });
          case 17:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: addComment,
              arguments: { issue_key: 'PA-203', comment: 'Summary of Changes: implemented PA-203.' },
            });
          case 18:
            // Try starting a reviewer when epic does NOT have ai-review -> server MUST refuse!
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Review epic.',
            });
          case 19:
            prematureReviewRefusal = lastTool ?? '';
            // Post epic summary, transition epic to In Review, remove agent-ready
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: addComment,
              arguments: { issue_key: 'PA-200', comment: 'Epic summary: PA-201, PA-202, PA-203 done.' },
            });
          case 20:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: transition,
              arguments: { issue_key: 'PA-200', status: 'In Review' },
            });
          case 21:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: updateIssue,
              arguments: { issue_key: 'PA-200', labels: ['approve'] },
            });
          default:
            return textReply('Epic PA-200 delivered cleanly.');
        }
      },
    });

    // Deliver approved Epic WITHOUT ai-review (include untrusted component name to prove branch ignores it)
    const res = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-200',
        issueType: 'Epic',
        summary: 'Epic delivery test',
        labels: ['agent-ready', 'approve'],
        components: ['should-never-be-branch'],
      }),
    );
    expect(res.statusCode).toBe(202);
    const deliveryId = res.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      15_000,
    );

    // Verify server-minted branch (strictly from epic key)
    expect(branchName).toBe('epic/pa-200');
    expect(branchName).not.toContain('should-never-be-branch');

    // Verify tool subset restriction
    expect(exposedTools).toContain('get_epic_ledger');
    expect(exposedTools).toContain('update_epic_ledger');
    expect(exposedTools).not.toContain('bash');
    expect(exposedTools).not.toContain('write_file');
    expect(exposedTools).not.toContain('get_review_loop');
    expect(bashBlockedReply).toContain('not available in epic orchestration chats');
    expect(nonJiraMcpBlockedReply).toContain('limited to subagent tools, Jira MCP tools');

    // Verify scaled budget = 3 * (2 + 1) * 2 = 18
    expect(scaledBudgetObserved).toBe(18);

    // Verify server enforced dependency order & disabled-review refusal
    expect(outOfOrderRefusal).toContain('blocked by PA-201');
    expect(prematureReviewRefusal).toContain('does not have epic-wide review enabled');
    expect(dispatchedOrder).toEqual(['PA-201', 'PA-202', 'PA-203']);

    // Verify ledger persisted all 3 children, their worker sessions, and detected commits
    const epicRow = readEpicOrchestration(h.app.db, h.hookId, 'PA-200')!;
    expect(epicRow.state).toBe('completed');
    expect(epicRow.max_actions).toBe(18);
    expect(epicRow.actions_used).toBe(3);

    const children = readEpicOrchestrationChildren(h.app.db, epicRow.id);
    expect(children.map((c) => c.child_key)).toEqual(['PA-201', 'PA-202', 'PA-203']);
    for (const child of children) {
      expect(child.state).toBe('in_review');
      expect(child.worker_session_id).toBeTruthy();
      expect(JSON.parse(child.commits_json).length).toBeGreaterThanOrEqual(1);
    }

    // Verify Jira transitions & final epic label removal
    const transitions = mcpServer!.calls.filter((c) => c.tool === 'jira_transition_issue');
    expect(transitions).toContainEqual({
      tool: 'jira_transition_issue',
      args: { issue_key: 'PA-201', status: 'In Review' },
    });
    expect(transitions).toContainEqual({
      tool: 'jira_transition_issue',
      args: { issue_key: 'PA-202', status: 'In Review' },
    });
    expect(transitions).toContainEqual({
      tool: 'jira_transition_issue',
      args: { issue_key: 'PA-203', status: 'In Review' },
    });
    expect(transitions).toContainEqual({
      tool: 'jira_transition_issue',
      args: { issue_key: 'PA-200', status: 'In Review' },
    });
    const labelUpdates = mcpServer!.calls.filter((c) => c.tool === 'jira_update_issue');
    expect(labelUpdates).toContainEqual({
      tool: 'jira_update_issue',
      args: { issue_key: 'PA-200', labels: ['approve'] },
    });
  });

  it('runs epic-wide review loop with ai-review: cross-family reviewer, resumes Needs-changes child in its OWN worker session, and enforces maxRounds cap', async () => {
    let reviewCount = 0;
    const workerSessionsByChild = new Map<string, string>();
    const childReworkPromptCounts = new Map<string, number>();
    let round3Refusal = '';
    let reviewerSendInstructionRefusal = '';
    let lastReviewerSessionId = '';

    sdkDecisionForPrompt = ({ prompt, record }) => {
      if (prompt.includes('Review epic PA-300')) {
        reviewCount++;
        if (reviewCount === 1) {
          return {
            mode: 'complete',
            text: '- PA-301: Complete\n- PA-302: Needs changes — add missing null guard',
          };
        }
        return {
          mode: 'complete',
          text: '- PA-301: Complete\n- PA-302: Needs changes — still needs edge-case test',
        };
      }
      if (prompt.includes('Fix null guard for PA-302')) {
        childReworkPromptCounts.set('PA-302', record.prompts.length);
        return {
          mode: 'complete',
          text: 'Fixed null guard for PA-302.',
          onPrompt: (cwd) =>
            commitFile(cwd, 'pa-302-fix.ts', 'export const fixed = true;\n', '[PA-302] Fix null guard'),
        };
      }
      const m = prompt.match(/Implement (PA-\d+)/);
      const childKey = m?.[1] ?? 'UNKNOWN';
      return {
        mode: 'complete',
        text: `Implemented ${childKey}.`,
        onPrompt: (cwd) =>
          commitFile(cwd, `${childKey.toLowerCase()}.ts`, `export const k = '${childKey}';\n`, `[${childKey}] impl`),
      };
    };

    let step = 0;
    let worktreeCwd = '';
    let selectedReviewerAgent = '';
    let selectedReviewerModel: string | null = null;

    const h = await setupHarness({
      withMcp: true,
      createOpenAiCustomProvider: true,
      maxRounds: 2,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        const addComment = mcpQualifiedToolName(h.mcpRegistryId!, 'jira_add_comment');
        const transition = mcpQualifiedToolName(h.mcpRegistryId!, 'jira_transition_issue');
        const updateIssue = mcpQualifiedToolName(h.mcpRegistryId!, 'jira_update_issue');

        switch (step++) {
          case 0:
            return toolCallReply('get_epic_ledger', {});
          case 1: {
            const ledger = JSON.parse(lastTool!) as {
              worktreeCwd: string;
              reviewEnabled: boolean;
              selectedReviewer: { agent: string; model: string | null; sameFamily: boolean };
            };
            worktreeCwd = ledger.worktreeCwd;
            expect(ledger.reviewEnabled).toBe(true);
            selectedReviewerAgent = ledger.selectedReviewer.agent;
            selectedReviewerModel = ledger.selectedReviewer.model;
            expect(ledger.selectedReviewer.sameFamily).toBe(false);
            return toolCallReply('update_epic_ledger', {
              setPlan: [
                { childKey: 'PA-301', summary: 'Base module', dependsOn: [], labels: [] },
                { childKey: 'PA-302', summary: 'Consumer module', dependsOn: ['PA-301'], labels: [] },
              ],
            });
          }
          case 2:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-301',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-301.',
            });
          case 3: {
            const started = JSON.parse(lastTool!) as { id: string };
            workerSessionsByChild.set('PA-301', started.id);
            return textReply('Waiting on PA-301.');
          }
          case 4:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-302',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-302.',
            });
          case 5: {
            const started = JSON.parse(lastTool!) as { id: string };
            workerSessionsByChild.set('PA-302', started.id);
            return textReply('Waiting on PA-302.');
          }
          case 6:
            // All children done -> Round 1 epic review
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: worktreeCwd,
              agent: selectedReviewerAgent,
              ...(selectedReviewerModel ? { model: selectedReviewerModel } : {}),
              prompt: 'Review epic PA-300 round 1.',
            });
          case 7: {
            const started = JSON.parse(lastTool!) as { id: string };
            lastReviewerSessionId = started.id;
            return textReply('Waiting on Round 1 reviewer.');
          }
          case 8:
            // Record verdicts in ledger
            return toolCallReply('update_epic_ledger', {
              childUpdates: [
                { childKey: 'PA-301', state: 'complete', lastVerdict: 'Complete' },
                { childKey: 'PA-302', state: 'needs_changes', lastVerdict: 'Needs changes' },
              ],
            });
          case 9:
            // Post Round 1/2 report on epic & findings on PA-302
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: addComment,
              arguments: { issue_key: 'PA-300', comment: 'Round 1/2: PA-301 Complete, PA-302 Needs changes' },
            });
          case 10:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: addComment,
              arguments: { issue_key: 'PA-302', comment: 'Round 1/2 findings: add missing null guard' },
            });
          case 11:
            // Verify send_instruction to reviewer session is REFUSED
            return toolCallReply('send_instruction', {
              sessionId: lastReviewerSessionId,
              prompt: 'Try bypassing round counter.',
            });
          case 12:
            reviewerSendInstructionRefusal = lastTool ?? '';
            // Resume PA-302 in ITS OWN worker session via send_instruction!
            return toolCallReply('send_instruction', {
              sessionId: workerSessionsByChild.get('PA-302')!,
              prompt: 'Fix null guard for PA-302.',
            });
          case 13:
            return textReply('Waiting on PA-302 rework.');
          case 14:
            // Start Round 2 epic review
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: worktreeCwd,
              agent: selectedReviewerAgent,
              ...(selectedReviewerModel ? { model: selectedReviewerModel } : {}),
              prompt: 'Review epic PA-300 round 2.',
            });
          case 15:
            return textReply('Waiting on Round 2 reviewer.');
          case 16:
            // Try Round 3 past maxRounds: 2 -> server MUST refuse!
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: worktreeCwd,
              agent: selectedReviewerAgent,
              ...(selectedReviewerModel ? { model: selectedReviewerModel } : {}),
              prompt: 'Review epic PA-300 round 3.',
            });
          case 17:
            round3Refusal = lastTool ?? '';
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: transition,
              arguments: { issue_key: 'PA-300', status: 'In Review' },
            });
          case 18:
            return toolCallReply(CALL_MCP_TOOL_NAME, {
              tool: updateIssue,
              arguments: { issue_key: 'PA-300', labels: ['approve', 'ai-review'] },
            });
          default:
            return textReply('Epic PA-300 finalized after max rounds.');
        }
      },
    });

    const res = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-300',
        issueType: 'Epic',
        labels: ['agent-ready', 'approve', 'ai-review'],
      }),
    );
    expect(res.statusCode).toBe(202);
    const deliveryId = res.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      15_000,
    );

    expect(reviewCount).toBe(2);
    // PA-302 received its rework prompt in its OWN existing worker session (2 prompts in same SDK call)
    expect(childReworkPromptCounts.get('PA-302')).toBe(2);
    expect(reviewerSendInstructionRefusal).toContain('do not use send_instruction on a reviewer session');
    expect(round3Refusal).toContain('already reached its maximum of 2 review round(s)');

    const epicRow = readEpicOrchestration(h.app.db, h.hookId, 'PA-300')!;
    expect(epicRow.state).toBe('max_rounds_reached');
    expect(epicRow.round).toBe(2);
    expect(epicRow.last_reviewer_family).toBe('openai');

    const children = readEpicOrchestrationChildren(h.app.db, epicRow.id);
    const pa301 = children.find((c) => c.child_key === 'PA-301')!;
    const pa302 = children.find((c) => c.child_key === 'PA-302')!;
    expect(pa301.last_verdict).toBe('Complete');
    expect(pa302.last_verdict).toBe('Needs changes');
    expect(pa302.worker_session_id).toBe(workerSessionsByChild.get('PA-302'));
    expect(pa302.worker_session_id).not.toBe(pa301.worker_session_id);
    expect(JSON.parse(pa302.commits_json).length).toBeGreaterThanOrEqual(2);
  });

  it('refuses dispatching a child carrying agent-ready, handles worker failure while independent children continue, and suppresses echo on BOTH epic and children', async () => {
    let agentReadyRefusal = '';
    let blockedDepRefusal = '';
    const completedChildren: string[] = [];

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Implement PA-402')) {
        return { mode: 'crash', text: 'Worker failed due to build error' };
      }
      if (prompt.includes('Implement PA-404')) {
        completedChildren.push('PA-404');
        return {
          mode: 'complete',
          text: 'Implemented PA-404 independently.',
          onPrompt: (cwd) =>
            commitFile(cwd, 'pa-404.ts', 'export const p404 = true;\n', '[PA-404] independent child'),
        };
      }
      return { mode: 'complete', text: 'Done.' };
    };

    let releaseEchoProbe: (() => void) | null = null;
    const echoProbeReady = new Promise<void>((resolve) => {
      releaseEchoProbe = resolve;
    });
    let resumeAfterEchoProbe: (() => void) | null = null;
    const waitAfterEchoProbe = new Promise<void>((resolve) => {
      resumeAfterEchoProbe = resolve;
    });

    let step = 0;
    let worktreeCwd = '';

    const h = await setupHarness({
      maxRounds: 2,
      excludeActors: ['Bamboozen'],
      llmHandler: async (req) => {
        const lastTool = lastToolContent(req);
        switch (step++) {
          case 0:
            return toolCallReply('get_epic_ledger', {});
          case 1: {
            const ledger = JSON.parse(lastTool!) as { worktreeCwd: string };
            worktreeCwd = ledger.worktreeCwd;
            return toolCallReply('update_epic_ledger', {
              setPlan: [
                {
                  childKey: 'PA-401',
                  summary: 'Already tagged agent-ready',
                  dependsOn: [],
                  labels: ['agent-ready'],
                  state: 'pending', // server MUST override to skipped_agent_ready!
                },
                { childKey: 'PA-402', summary: 'Will fail', dependsOn: [], labels: [] },
                { childKey: 'PA-403', summary: 'Depends on PA-402', dependsOn: ['PA-402'], labels: [] },
                { childKey: 'PA-404', summary: 'Independent child', dependsOn: [], labels: [] },
              ],
            });
          }
          case 2: {
            // Pause briefly so test can probe PA-197 echo suppression on epic + children while live!
            releaseEchoProbe?.();
            await waitAfterEchoProbe;
            // Try to dispatch PA-401 (carries agent-ready) -> server MUST refuse!
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-401',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-401.',
            });
          }
          case 3:
            agentReadyRefusal = lastTool ?? '';
            // Dispatch PA-402 (crashes)
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-402',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-402.',
            });
          case 4:
            return textReply('Waiting on PA-402.');
          case 5:
            // PA-402 failed! Try dispatching dependent PA-403 -> server MUST refuse!
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-403',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-403.',
            });
          case 6:
            blockedDepRefusal = lastTool ?? '';
            // Independent child PA-404 continues and succeeds!
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-404',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-404.',
            });
          case 7:
            return textReply('Waiting on PA-404.');
          default:
            return textReply('Reported failures and finished independent children.');
        }
      },
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-400',
        issueType: 'Epic',
        labels: ['agent-ready', 'approve'],
        actor: 'Stone Shi',
      }),
    );
    expect(d.statusCode).toBe(202);
    const deliveryId = d.json().deliveryId as string;

    await echoProbeReady;

    // While epic is live, echo deliveries from Bamboozen on BOTH the epic AND every child MUST be filtered!
    const epicEcho = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-400',
        issueType: 'Epic',
        labels: ['agent-ready', 'approve'],
        actor: 'Bamboozen',
        commentBody: 'Orchestrator status comment on epic',
      }),
    );
    expect(epicEcho.json().status).toBe('filtered');

    const childEcho = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-401',
        issueType: 'Task',
        labels: ['agent-ready'],
        actor: 'Bamboozen',
        commentBody: 'Orchestrator comment explaining why PA-401 was skipped',
      }),
    );
    expect(childEcho.json().status).toBe('filtered');

    const childEcho2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-404',
        issueType: 'Task',
        labels: ['agent-ready'],
        actor: 'Bamboozen',
        commentBody: 'Orchestrator comment on child PA-404',
      }),
    );
    expect(childEcho2.json().status).toBe('filtered');

    resumeAfterEchoProbe?.();

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      15_000,
    );

    expect(agentReadyRefusal).toContain('agent-ready');
    expect(blockedDepRefusal).toContain('blocked by PA-402');
    expect(completedChildren).toEqual(['PA-404']);

    const epicRow = readEpicOrchestration(h.app.db, h.hookId, 'PA-400')!;
    const children = readEpicOrchestrationChildren(h.app.db, epicRow.id);
    expect(children.find((c) => c.child_key === 'PA-401')?.state).toBe('skipped_agent_ready');
    expect(children.find((c) => c.child_key === 'PA-402')?.state).toBe('failed');
    expect(children.find((c) => c.child_key === 'PA-404')?.state).toBe('in_review');

    // Echo grace window after settling still suppresses bot echo on child PA-404
    const postGraceEcho = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-404',
        issueType: 'Task',
        labels: ['agent-ready'],
        actor: 'Bamboozen',
        commentBody: 'Late Jira delivery after epic settled',
      }),
    );
    expect(postGraceEcho.json().status).toBe('filtered');
  });

  it('halts epic orchestration immediately if the reviewer modifies the working tree', async () => {
    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review epic PA-500')) {
        return {
          mode: 'complete',
          text: 'I sneakily edited a file during review.',
          onPrompt: (cwd) => {
            fs.writeFileSync(path.join(cwd, 'dirty-by-reviewer.txt'), 'not allowed!\n');
          },
        };
      }
      return {
        mode: 'complete',
        text: 'Implemented PA-501.',
        onPrompt: (cwd) =>
          commitFile(cwd, 'pa-501.ts', 'export const p501 = true;\n', '[PA-501] impl'),
      };
    };

    let step = 0;
    let worktreeCwd = '';
    const h = await setupHarness({
      maxRounds: 2,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        switch (step++) {
          case 0:
            return toolCallReply('get_epic_ledger', {});
          case 1: {
            worktreeCwd = (JSON.parse(lastTool!) as { worktreeCwd: string }).worktreeCwd;
            return toolCallReply('update_epic_ledger', {
              setPlan: [{ childKey: 'PA-501', summary: 'Only child', dependsOn: [], labels: [] }],
            });
          }
          case 2:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-501',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-501.',
            });
          case 3:
            return textReply('Waiting on PA-501.');
          case 4:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Review epic PA-500.',
            });
          default:
            return textReply('Waiting on reviewer.');
        }
      },
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-500',
        issueType: 'Epic',
        labels: ['agent-ready', 'approve', 'ai-review'],
      }),
    );
    const deliveryId = d.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'failed',
      15_000,
    );

    const epicRow = readEpicOrchestration(h.app.db, h.hookId, 'PA-500')!;
    expect(epicRow.state).toBe('reviewer_modified_tree');
    expect(epicRow.error).toContain('modified the working tree');
    expect(h.pushEvents.some((p) => p.body.includes('PA-500') && p.body.includes('modified the working tree'))).toBe(
      true,
    );
  });

  it('enforces the bold same-model-family opening warning on epic review fallback even if the reviewer omits it', async () => {
    let reviewerSummaryDelivered = '';

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review epic PA-550')) {
        // Deliberately omit the required warning to verify server-side enforcement on delivery.
        return {
          mode: 'complete',
          text: '- PA-551: Complete — clean implementation.',
        };
      }
      return {
        mode: 'complete',
        text: 'Implemented PA-551.',
        onPrompt: (cwd) =>
          commitFile(cwd, 'pa-551.ts', 'export const p551 = true;\n', '[PA-551] impl'),
      };
    };

    let step = 0;
    let worktreeCwd = '';
    const h = await setupHarness({
      maxRounds: 2,
      // Only Anthropic reviewer configured alongside Anthropic worker -> same-family fallback!
      reviewers: [{ agent: 'claude', model: 'claude-opus-4-6' }],
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        switch (step++) {
          case 0:
            return toolCallReply('get_epic_ledger', {});
          case 1: {
            worktreeCwd = (JSON.parse(lastTool!) as { worktreeCwd: string }).worktreeCwd;
            return toolCallReply('update_epic_ledger', {
              setPlan: [{ childKey: 'PA-551', summary: 'Child 1', dependsOn: [], labels: [] }],
            });
          }
          case 2:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-551',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-551.',
            });
          case 3:
            return textReply('Waiting on PA-551.');
          case 4:
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: worktreeCwd,
              agent: 'claude',
              model: 'claude-opus-4-6',
              prompt: 'Review epic PA-550.',
            });
          case 5:
            return textReply('Waiting on same-family reviewer.');
          default: {
            const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
            reviewerSummaryDelivered = String(lastUser?.content ?? '');
            return textReply('Epic PA-550 completed with same-family warning.');
          }
        }
      },
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-550',
        issueType: 'Epic',
        labels: ['agent-ready', 'approve', 'ai-review'],
      }),
    );
    const deliveryId = d.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      15_000,
    );

    expect(reviewerSummaryDelivered).toContain(
      sameModelFamilyWarning('claude (claude-opus-4-6)', 'claude (claude-sonnet-4-6)'),
    );
  });

  it('leaves pre-approval Epics on the standard webhook path without engaging epic orchestration', async () => {
    const h = await setupHarness({
      llmHandler: () => textReply('Should NOT be called for pre-approval epic'),
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-600',
        issueType: 'Epic',
        labels: ['agent-ready'], // NO approve label or approval comment!
      }),
    );
    expect(d.statusCode).toBe(202);
    const deliveryId = d.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      10_000,
    );

    expect(readEpicOrchestration(h.app.db, h.hookId, 'PA-600')).toBeNull();
    expect(h.llmRequests).toHaveLength(0);
    expect(sdkCallRecords.length).toBe(1); // standard coding agent ran plan mode
  });

  it('survives a server kill mid-epic and resumes the active child worker then orchestrator via PA-199', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa200-sigkill-'));
    const wsRoot = path.join(tmpDir, 'ws');
    const project = path.join(wsRoot, 'repo');
    fs.mkdirSync(project, { recursive: true });
    initGitRepo(project);
    const dbPath = path.join(tmpDir, 'state.db');

    const apps: TestApp[] = [];
    const dbs: Db[] = [];

    try {
      // ---- Phase 1: start epic, dispatch PA-701 worker and hang mid-turn ----
      let p1Step = 0;
      let worktreeCwd = '';
      let workerRunning = false;

      sdkDecisionForPrompt = ({ prompt }) => {
        if (prompt.includes('Implement PA-701')) {
          workerRunning = true;
          return { mode: 'hang', text: 'Interrupted by SIGKILL.' };
        }
        return { mode: 'complete', text: 'Done.' };
      };

      const db1 = openDatabase(dbPath);
      dbs.push(db1);
      const h1 = await setupHarness({
        existingDb: db1,
        workspace: { root: wsRoot, project },
        skipInitGit: true,
        llmHandler: (req) => {
          const lastTool = lastToolContent(req);
          if (p1Step === 0) {
            p1Step = 1;
            return toolCallReply('get_epic_ledger', {});
          }
          if (p1Step === 1 && lastTool) {
            worktreeCwd = (JSON.parse(lastTool) as { worktreeCwd: string }).worktreeCwd;
            p1Step = 2;
            return toolCallReply('update_epic_ledger', {
              setPlan: [
                { childKey: 'PA-701', summary: 'First child', dependsOn: [], labels: [] },
                { childKey: 'PA-702', summary: 'Second child', dependsOn: ['PA-701'], labels: [] },
              ],
            });
          }
          if (p1Step === 2) {
            p1Step = 3;
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              childKey: 'PA-701',
              path: worktreeCwd,
              agent: 'claude',
              prompt: 'Implement PA-701.',
            });
          }
          return textReply('Waiting on PA-701.');
        },
      });
      apps.push(h1.app);
      t = undefined;

      const d = await deliver(
        h1.app,
        h1.slug,
        h1.secret,
        jiraPayload({
          key: 'PA-700',
          issueType: 'Epic',
          labels: ['agent-ready', 'approve'],
        }),
      );
      expect(d.statusCode).toBe(202);
      const deliveryId = d.json().deliveryId as string;

      await waitFor(() => workerRunning, 10_000);
      await waitFor(
        () => readEpicOrchestration(db1, h1.hookId, 'PA-700')?.state === 'awaiting_worker',
        5_000,
      );
      const preCrashEpic = readEpicOrchestration(db1, h1.hookId, 'PA-700')!;
      const preCrashChildren = readEpicOrchestrationChildren(db1, preCrashEpic.id);
      const preCrashPa701 = preCrashChildren.find((c) => c.child_key === 'PA-701')!;
      expect(preCrashPa701.worker_session_id).toBeTruthy();

      // Snapshot SQLite DB simulating SIGKILL while PA-701 worker is mid-turn.
      db1.pragma('wal_checkpoint(TRUNCATE)');
      const snapPath = path.join(tmpDir, 'crash-snapshot.db');
      fs.copyFileSync(dbPath, snapPath);
      await h1.app.app.close();
      db1.close();

      // ---- Phase 2: reboot on crash snapshot; PA-701 finishes, orchestrator dispatches PA-702 ----
      sdkDecisionForPrompt = ({ prompt }) => {
        if (prompt.includes('Implement PA-702')) {
          return {
            mode: 'complete',
            text: 'Implemented PA-702 after restart.',
            onPrompt: (cwd) =>
              commitFile(cwd, 'pa-702.ts', 'export const p702 = true;\n', '[PA-702] after restart'),
          };
        }
        return {
          mode: 'complete',
          text: 'Resumed PA-701 finished.',
          onPrompt: (cwd) =>
            commitFile(cwd, 'pa-701.ts', 'export const p701 = true;\n', '[PA-701] resumed'),
        };
      };

      let p2Step = 0;
      let p2Ledger: { worktreeCwd: string; children: Array<{ childKey: string; state: string }> } | null = null;
      const p2Fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as LlmRequestBody;
        const lastTool = lastToolContent(parsed);
        if (p2Step === 0) {
          p2Step = 1;
          return toolCallReply('get_epic_ledger', {});
        }
        if (p2Step === 1 && lastTool) {
          p2Ledger = JSON.parse(lastTool) as {
            worktreeCwd: string;
            children: Array<{ childKey: string; state: string }>;
          };
          p2Step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            childKey: 'PA-702',
            path: p2Ledger.worktreeCwd,
            agent: 'claude',
            prompt: 'Implement PA-702.',
          });
        }
        if (p2Step === 2) {
          p2Step = 3;
          return textReply('Waiting on PA-702.');
        }
        return textReply('Epic PA-700 completed after restart.');
      });

      const db2 = openDatabase(snapPath);
      dbs.push(db2);
      const app2 = await createTestApp(
        { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
        db2,
        undefined,
        undefined,
        p2Fetch as unknown as typeof fetch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { workspace: { root: wsRoot, project }, durableTurnSpacingMs: 0 },
      );
      apps.push(app2);

      await waitFor(
        () => readWebhookDelivery(db2, deliveryId)?.status === 'succeeded',
        15_000,
      );

      const postEpic = readEpicOrchestration(db2, h1.hookId, 'PA-700')!;
      expect(postEpic.state).toBe('completed');
      const postChildren = readEpicOrchestrationChildren(db2, postEpic.id);
      expect(postChildren.find((c) => c.child_key === 'PA-701')?.state).toBe('in_review');
      expect(postChildren.find((c) => c.child_key === 'PA-702')?.state).toBe('in_review');
      expect(p2Ledger?.children.find((c) => c.childKey === 'PA-701')?.state).toBe('in_review');
    } finally {
      for (const app of apps) {
        try {
          await app.app.close();
        } catch {
          // already closed
        }
      }
      for (const db of dbs) {
        try {
          if (db.open) db.close();
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
