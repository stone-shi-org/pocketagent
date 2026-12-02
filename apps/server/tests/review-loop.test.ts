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
  inferModelFamily,
  mcpQualifiedToolName,
  pocketAgentId,
  reviewLoopActionBudget,
  sameModelFamilyWarning,
  selectReviewLoopReviewer,
  type PushPayload,
} from '@pocketagent/protocol';
import {
  openDatabase,
  readReviewLoop,
  readWebhookDelivery,
  readWebhookIssueSession,
  type Db,
} from '../src/db/index.js';
import { parseJiraEvent } from '../src/webhooks/jira.js';
import {
  hasImplementationApproval,
  shouldEngageReviewLoop,
} from '../src/webhooks/review-loop.js';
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
  mode: 'complete' | 'hang';
  text?: string;
  isError?: boolean;
  /** Optional side-effect executed inside the agent's cwd (e.g. git commit or dirty edit). */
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
        : `claude-conv-${++sdkCallSeq}`;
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
// Helpers: git repo, HTTP plumbing, fake LLM SSE, fake Jira + non-Jira MCP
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
  labels?: string[];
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
  if (opts.labels !== undefined) fields.labels = opts.labels;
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
      'jira_add_comment',
      {
        description: 'Add a comment to a Jira issue.',
        inputSchema: { issue_key: z.string(), comment: z.string() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_add_comment', args });
        return { content: [{ type: 'text' as const, text: `commented on ${args.issue_key}` }] };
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
        return {
          content: [{ type: 'text' as const, text: `transitioned ${args.issue_key} -> ${args.status}` }],
        };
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
        return { content: [{ type: 'text' as const, text: `updated ${args.issue_key}` }] };
      },
    );
    server.registerTool(
      'echo',
      {
        description: 'Read-only echo tool.',
        inputSchema: { text: z.string() },
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        calls.push({ tool: 'echo', args });
        return { content: [{ type: 'text' as const, text: `echo:${args.text}` }] };
      },
    );
    server.registerTool(
      'delete_thing',
      {
        description: 'Non-Jira mutating tool (must be blocked in review-loop orchestrator chats).',
        inputSchema: { id: z.string() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'delete_thing', args });
        return { content: [{ type: 'text' as const, text: `deleted:${args.id}` }] };
      },
    );
    return server;
  };

  const httpServer = http.createServer(async (req, res) => {
    const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let entry = sid ? sessions.get(sid) : undefined;
      if (!entry) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, { server, transport });
          },
        });
        const server = buildServer();
        await server.connect(transport);
        entry = { server, transport };
      }
      await entry.transport.handleRequest(req, res, parsed);
      return;
    }
    if (sid && sessions.has(sid)) {
      await sessions.get(sid)!.transport.handleRequest(req, res);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    async close() {
      for (const { transport } of sessions.values()) {
        await transport.close().catch(() => undefined);
      }
      sessions.clear();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

// ===========================================================================
// 1. Unit tests: model-family inference, reviewer selection, approval matching
// ===========================================================================

describe('model-family inference & reviewer selection (PA-198)', () => {
  it('classifies built-in agents, explicit models, router prefixes, and custom Claude providers strictly by model', () => {
    expect(inferModelFamily('claude', null)).toBe('anthropic');
    expect(inferModelFamily('claude', 'claude-sonnet-4-6')).toBe('anthropic');
    expect(inferModelFamily('codex', null)).toBe('openai');
    expect(inferModelFamily('codex', 'gpt-5.4')).toBe('openai');
    expect(inferModelFamily('codex', 'o3-mini')).toBe('openai');
    expect(inferModelFamily('agy', 'gemini-2.5-pro')).toBe('google');
    expect(inferModelFamily('agy', 'claude-opus-4-6')).toBe('anthropic');
    expect(inferModelFamily('agy', null)).toBe('google');
    expect(inferModelFamily('opencode', null)).toBe('unknown');

    // Custom Claude provider is judged strictly by its model — never assumed Anthropic.
    expect(inferModelFamily('custom-claude:router', 'gpt-5.4')).toBe('openai');
    expect(inferModelFamily('custom-claude:router', 'openrouter/google/gemini-2.5-pro')).toBe('google');
    expect(inferModelFamily('custom-claude:router', 'omniroute/anthropic/claude-opus-4-6')).toBe('anthropic');
    expect(inferModelFamily('custom-claude:router', 'deepseek-r1')).toBe('deepseek');
    expect(inferModelFamily('custom-claude:router', 'qwen-2.5-coder-32b')).toBe('qwen');
    expect(inferModelFamily('custom-claude:router', 'glm-4.7')).toBe('zhipu');
    expect(inferModelFamily('custom-claude:router', 'kimi-k2')).toBe('moonshot');
    expect(inferModelFamily('custom-claude:router', 'minimax-m1')).toBe('minimax');
    expect(inferModelFamily('custom-claude:router', null)).toBe('unknown');
  });

  it('picks the first cross-family reviewer in priority order, and warns on same-family fallback', () => {
    const picked = selectReviewLoopReviewer(
      { agent: 'claude', model: 'claude-sonnet-4-6' },
      [
        { agent: 'custom-claude:anthro', model: 'claude-opus-4-6' },
        { agent: 'custom-claude:openai', model: 'gpt-5.4' },
        { agent: 'agy', model: 'gemini-2.5-pro' },
      ],
    );
    expect(picked).not.toBeNull();
    expect(picked?.agent).toBe('custom-claude:openai');
    expect(picked?.family).toBe('openai');
    expect(picked?.sameFamily).toBe(false);
    expect(picked?.sameFamilyWarning).toBeNull();

    const fallback = selectReviewLoopReviewer(
      { agent: 'claude', model: 'claude-sonnet-4-6' },
      [
        { agent: 'custom-claude:anthro', model: 'claude-opus-4-6' },
        { agent: 'claude', model: 'claude-haiku-4-5' },
      ],
    );
    expect(fallback).not.toBeNull();
    expect(fallback?.agent).toBe('custom-claude:anthro');
    expect(fallback?.sameFamily).toBe(true);
    expect(fallback?.sameFamilyWarning).toBe(
      sameModelFamilyWarning('custom-claude:anthro (claude-opus-4-6)', 'claude (claude-sonnet-4-6)'),
    );
    expect(fallback?.sameFamilyWarning).toBe(
      '**⚠ Same-model-family review: custom-claude:anthro (claude-opus-4-6) reviews claude (claude-sonnet-4-6).**',
    );
  });

  it('computes the review-loop action budget as (maxRounds + 1) * 2', () => {
    expect(reviewLoopActionBudget(1)).toBe(4);
    expect(reviewLoopActionBudget(3)).toBe(8);
    expect(reviewLoopActionBudget(5)).toBe(12);
  });

  it('evaluates implementation approval and review-loop engagement accurately', () => {
    const cfg = {
      enabled: true,
      triggerLabel: 'ai-review',
      orchestratorAgent: pocketAgentId('orch'),
      reviewers: [{ agent: 'codex' }],
      maxRounds: 3,
      workersInheritSkipPermissions: false,
    };

    const parsedFor = (raw: string) => {
      const payload = JSON.parse(raw);
      const parsed = parseJiraEvent(payload);
      if (!parsed.ok) throw new Error(parsed.reason);
      return { facts: parsed.facts, payload };
    };

    // Approved via label
    {
      const { facts, payload } = parsedFor(jiraPayload({ labels: ['ai-review', 'agent-ready', 'approve'] }));
      expect(hasImplementationApproval(facts, payload, {})).toBe(true);
    }
    {
      const { facts, payload } = parsedFor(jiraPayload({ labels: ['ai-review', 'agent-ready', 'Approved'] }));
      expect(hasImplementationApproval(facts, payload, {})).toBe(true);
    }

    // Approved via human comment ("go ahead" / "fix it"), negated or bot comments ignored
    {
      const { facts, payload } = parsedFor(
        jiraPayload({ labels: ['ai-review', 'agent-ready'], commentBody: 'Looks good, go ahead!' }),
      );
      expect(hasImplementationApproval(facts, payload, { agentIdentity: 'Bamboozen' })).toBe(true);
    }
    {
      const { facts, payload } = parsedFor(
        jiraPayload({ labels: ['ai-review', 'agent-ready'], commentBody: 'Please do not approve yet' }),
      );
      expect(hasImplementationApproval(facts, payload, { agentIdentity: 'Bamboozen' })).toBe(false);
    }
    {
      const { facts, payload } = parsedFor(
        jiraPayload({
          labels: ['ai-review', 'agent-ready'],
          commentBody: 'go ahead',
          commentAuthor: 'Bamboozen',
        }),
      );
      expect(hasImplementationApproval(facts, payload, { agentIdentity: 'Bamboozen' })).toBe(false);
    }

    // Engagement requires all three: ai-review + agent-ready + approval
    const baseHook = {
      type: 'jira',
      config_json: JSON.stringify({ type: 'jira', filter: {} }),
      review_loop_json: JSON.stringify(cfg),
      agent_identity: 'Bamboozen',
    } as Parameters<typeof shouldEngageReviewLoop>[0];
    {
      const { facts, payload } = parsedFor(
        jiraPayload({ labels: ['ai-review', 'agent-ready', 'approve'] }),
      );
      expect(shouldEngageReviewLoop(baseHook, facts, payload, {})).not.toBeNull();
    }
    {
      const { facts, payload } = parsedFor(
        jiraPayload({ labels: ['agent-ready', 'approve'] }),
      );
      expect(shouldEngageReviewLoop(baseHook, facts, payload, {})).toBeNull();
    }
    {
      const { facts, payload } = parsedFor(
        jiraPayload({ labels: ['ai-review', 'approve'] }),
      );
      expect(shouldEngageReviewLoop(baseHook, facts, payload, {})).toBeNull();
    }
    {
      const { facts, payload } = parsedFor(
        jiraPayload({ labels: ['ai-review', 'agent-ready'] }),
      );
      expect(shouldEngageReviewLoop(baseHook, facts, payload, {})).toBeNull();
    }
  });
});

// ===========================================================================
// 2. Webhook CRUD & route validation
// ===========================================================================

describe('review-loop webhook validation (PA-198)', () => {
  let t: TestApp;

  afterEach(async () => {
    if (t) await t.cleanup();
  });

  const post = (url: string, payload?: unknown) =>
    t.app.inject({
      method: 'POST',
      url,
      headers: authHeaders(t.cookie),
      ...(payload !== undefined ? { payload } : {}),
    });
  const get = (url: string) =>
    t.app.inject({ method: 'GET', url, headers: authHeaders(t.cookie) });
  const patch = (url: string, payload: unknown) =>
    t.app.inject({ method: 'PATCH', url, headers: authHeaders(t.cookie), payload });

  it('persists valid reviewLoop config and rejects invalid orchestrator, reviewer, or maxRounds', async () => {
    t = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY });
    const ws = (await post('/api/planner/workspaces', { name: 'Reviewer Orch' })).json();
    const orchId = pocketAgentId(ws.id);

    const created = await post('/api/webhooks', {
      name: 'Jira with review loop',
      slug: 'jira-rl',
      cwd: t.projectDir,
      agent: 'claude',
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          triggerLabel: 'ai-review',
          orchestratorAgent: orchId,
          reviewers: [{ agent: 'claude', model: 'claude-opus-4-6' }],
          maxRounds: 4,
          workersInheritSkipPermissions: false,
        },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const hookId = created.json().webhook.id as string;

    const fetched = (await get(`/api/webhooks/${hookId}`)).json();
    expect(fetched.config.reviewLoop).toMatchObject({
      enabled: true,
      triggerLabel: 'ai-review',
      orchestratorAgent: orchId,
      maxRounds: 4,
      workersInheritSkipPermissions: false,
    });

    // Reject non-PocketAgent orchestrator
    const badOrch = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          orchestratorAgent: 'claude',
          reviewers: [{ agent: 'claude' }],
        },
      },
    });
    expect(badOrch.statusCode).toBe(400);
    expect(badOrch.json().error.message).toMatch(/Pocket Agent/);

    // Reject non-structured reviewer (`shell`)
    const badRev = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          orchestratorAgent: orchId,
          reviewers: [{ agent: 'shell' }],
        },
      },
    });
    expect(badRev.statusCode).toBe(400);
    expect(badRev.json().error.message).toMatch(/no structured mode/);

    // Reject empty reviewers when enabled
    const noRev = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          orchestratorAgent: orchId,
          reviewers: [],
        },
      },
    });
    expect(noRev.statusCode).toBe(400);
    expect(noRev.json().error.message).toMatch(/at least one reviewer/i);

    // Reject custom Claude provider without allowUnattended opt-in
    const attendedProv = (
      await post('/api/custom-claude-providers', {
        name: 'Attended Only',
        providerKind: 'claude-compatible',
        baseUrl: 'https://attended.example.com/anthropic',
        apiKey: 'sk-test-attended',
        models: ['gpt-5.4'],
        defaultModel: 'gpt-5.4',
        allowUnattended: false,
      })
    ).json();
    const badAttended = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          orchestratorAgent: orchId,
          reviewers: [{ agent: attendedProv.id }],
        },
      },
    });
    expect(badAttended.statusCode).toBe(400);
    expect(badAttended.json().error.message).toMatch(/only available for sessions you start yourself/i);

    // Reject out-of-range maxRounds via Zod schema
    const badRounds = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          orchestratorAgent: orchId,
          reviewers: [{ agent: 'claude' }],
          maxRounds: 99,
        },
      },
    });
    expect(badRounds.statusCode).toBe(400);
  });
});

// ===========================================================================
// 3. End-to-end review-loop orchestration tests
// ===========================================================================

describe('review-loop orchestration end-to-end (PA-198)', () => {
  let t: TestApp | undefined;
  let mcpServer: Awaited<ReturnType<typeof startJiraTestMcpServer>> | undefined;

  beforeEach(() => {
    sdkCallSeq = 0;
    sdkCallRecords = [];
    sdkDecisionForPrompt = null;
  });

  afterEach(async () => {
    await mcpServer?.close();
    mcpServer = undefined;
    if (t) {
      await t.cleanup();
      t = undefined;
    }
  });

  const post = (app: TestApp, url: string, payload?: unknown) =>
    app.app.inject({
      method: 'POST',
      url,
      headers: authHeaders(app.cookie),
      ...(payload !== undefined ? { payload } : {}),
    });
  const get = (app: TestApp, url: string) =>
    app.app.inject({ method: 'GET', url, headers: authHeaders(app.cookie) });
  const patch = (app: TestApp, url: string, payload: unknown) =>
    app.app.inject({ method: 'PATCH', url, headers: authHeaders(app.cookie), payload });

  function deliver(app: TestApp, slug: string, secret: string, body: string) {
    return app.app.inject({
      method: 'POST',
      url: `/api/hooks/${slug}`,
      headers: { 'content-type': 'application/json', 'x-hub-signature': sign(secret, body) },
      payload: body,
    });
  }

  async function setupHarness(opts: {
    llmHandler: (req: LlmRequestBody, callIndex: number) => Response;
    registerMcp?: boolean;
    createOpenAiCustomProvider?: boolean;
    webhookOverrides?: Record<string, unknown>;
    reviewLoopOverrides?: Record<string, unknown>;
    existingDb?: Db;
    workspace?: { root: string; project: string };
    skipInitGit?: boolean;
  }): Promise<{
    app: TestApp;
    orchWorkspaceId: string;
    orchAgentId: string;
    openaiProviderId: string | null;
    hookId: string;
    slug: string;
    secret: string;
    mcpRegistryId: string | null;
    llmCalls: LlmRequestBody[];
  }> {
    const llmCalls: LlmRequestBody[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as LlmRequestBody;
      const idx = llmCalls.length;
      llmCalls.push(parsed);
      return opts.llmHandler(parsed, idx);
    });

    const app = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY },
      opts.existingDb,
      undefined,
      undefined,
      fetchImpl as unknown as typeof fetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.workspace ? { workspace: opts.workspace } : {},
    );
    t = app;
    if (!opts.skipInitGit) {
      initGitRepo(app.projectDir);
    }

    await patch(app, '/api/planner/settings', { baseUrl: 'https://api.example.com' });
    const ws = (await post(app, '/api/planner/workspaces', { name: 'Review Orchestrator' })).json();
    const orchWorkspaceId = ws.id as string;
    const orchAgentId = pocketAgentId(orchWorkspaceId);

    let openaiProviderId: string | null = null;
    if (opts.createOpenAiCustomProvider) {
      const provRes = await post(app, '/api/custom-claude-providers', {
        name: 'OpenAI Router',
        providerKind: 'claude-compatible',
        baseUrl: 'https://router.example.com/anthropic',
        apiKey: 'sk-test-router-key',
        models: ['gpt-5.4'],
        defaultModel: 'gpt-5.4',
        allowUnattended: true,
      });
      expect(provRes.statusCode, provRes.body).toBe(201);
      openaiProviderId = provRes.json().id as string;
    }

    let mcpRegistryId: string | null = null;
    if (opts.registerMcp) {
      mcpServer = await startJiraTestMcpServer();
      const regRes = await post(app, '/api/mcp-registries', {
        name: 'Jira',
        transport: 'streamable_http',
        url: mcpServer.url,
        authKind: 'none',
      });
      expect(regRes.statusCode, regRes.body).toBe(201);
      const regId = regRes.json().id as string;
      const testRes = await post(app, `/api/mcp-registries/${encodeURIComponent(regId)}/test`);
      expect(testRes.json().ok).toBe(true);
      mcpRegistryId = regId;
    }

    const reviewers =
      (opts.reviewLoopOverrides?.reviewers as Array<{ agent: string; model?: string }> | undefined) ??
      (openaiProviderId
        ? [
            { agent: 'claude', model: 'claude-sonnet-4-6' },
            { agent: openaiProviderId, model: 'gpt-5.4' },
          ]
        : [{ agent: 'claude', model: 'claude-sonnet-4-6' }]);

    const hookRes = await post(app, '/api/webhooks', {
      name: 'Jira Dev Loop',
      slug: 'jira-dev',
      cwd: app.projectDir,
      agent: 'claude',
      model: 'claude-sonnet-4-6',
      conversationMode: 'per-issue',
      worktreeMode: 'new-branch',
      skipPermissions: true,
      agentIdentity: 'Bamboozen',
      echoGraceSeconds: 60,
      ...(opts.webhookOverrides ?? {}),
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
        projectMap: [{ projectKey: 'PA', cwd: app.projectDir }],
        reviewLoop: {
          enabled: true,
          triggerLabel: 'ai-review',
          orchestratorAgent: orchAgentId,
          orchestratorModel: 'gpt-4o-mini',
          reviewers,
          maxRounds: 3,
          workersInheritSkipPermissions: true,
          ...(opts.reviewLoopOverrides ?? {}),
        },
      },
    });
    expect(hookRes.statusCode, hookRes.body).toBe(201);
    const body = hookRes.json();
    return {
      app,
      orchWorkspaceId,
      orchAgentId,
      openaiProviderId,
      hookId: body.webhook.id as string,
      slug: body.webhook.slug as string,
      secret: body.secret as string,
      mcpRegistryId,
      llmCalls,
    };
  }

  /** Helper: pull the last tool result message JSON from an LLM request. */
  function lastToolContent(req: LlmRequestBody): string | null {
    for (let i = req.messages.length - 1; i >= 0; i--) {
      if (req.messages[i]?.role === 'tool') {
        return req.messages[i]?.content ?? null;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // A. Without `ai-review` & before approval unchanged; pre-approval worker reused
  // -------------------------------------------------------------------------

  it('leaves behavior unchanged without ai-review or before approval, then reuses the pre-approval worker session once approved', async () => {
    let phase = 0;
    let observedLedger: Record<string, unknown> | null = null;
    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (phase === 0) {
          phase = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (phase === 1 && lastTool) {
          observedLedger = JSON.parse(lastTool) as Record<string, unknown>;
          phase = 2;
          return toolCallReply('send_instruction', {
            sessionId: String(observedLedger.workerSessionId),
            prompt: 'Implement the approved plan for PA-50.',
          });
        }
        if (phase === 2) {
          phase = 3;
          return textReply('Waiting for existing worker session to finish.');
        }
        if (phase === 3) {
          phase = 4;
          const sel = observedLedger?.selectedReviewer as { agent: string; model?: string };
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(observedLedger?.worktreeCwd),
            agent: sel.agent,
            model: sel.model,
            prompt: 'Review PA-50 diff.',
          });
        }
        if (phase === 4) {
          phase = 5;
          return textReply('Waiting for reviewer.');
        }
        return textReply('PA-50 approved after 1 round.');
      },
    });

    // 1. Without `ai-review`: normal direct coding run, no review_loops row.
    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-49', labels: ['agent-ready', 'approve'] }),
    );
    expect(d1.statusCode).toBe(202);
    const d1Id = d1.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(h.app.db, d1Id)?.status === 'succeeded');
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-49')).toBeNull();
    expect(h.llmCalls).toHaveLength(0);

    // 2. With `ai-review` + `agent-ready` BEFORE approval: normal coding triage/plan session.
    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-50', labels: ['ai-review', 'agent-ready'] }),
    );
    expect(d2.statusCode).toBe(202);
    const d2Id = d2.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(h.app.db, d2Id)?.status === 'succeeded');
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-50')).toBeNull();
    const preApprovalSession = readWebhookIssueSession(h.app.db, h.hookId, 'PA-50');
    expect(preApprovalSession).not.toBeNull();
    expect(preApprovalSession?.session_id).toBeTruthy();

    // 3. Now approved (`approve` label added): review loop engages and reuses that worker session!
    const d3 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-50', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d3.statusCode).toBe(202);
    expect(d3.json().status, d3.body).toBe('running');
    const d3Id = d3.json().deliveryId as string;
    await waitFor(() => {
      const row = readWebhookDelivery(h.app.db, d3Id);
      if (row?.status === 'failed') throw new Error(`d3 failed: ${row.reason}`);
      return row?.status === 'succeeded';
    }, 10_000);

    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-50');
    expect(loop?.state).toBe('completed');
    expect(loop?.round).toBe(1);
    expect(observedLedger?.workerSessionId).toBe(preApprovalSession?.session_id);
    // Worker conversation from triage was reused (same agentSessionId received both prompts).
    const preWorkerRecord = sdkCallRecords.find(
      (r) => r.agentSessionId === preApprovalSession?.agent_session_id,
    );
    expect(preWorkerRecord?.prompts.length).toBe(2);
    expect(preWorkerRecord?.prompts[1]).toContain('Implement the approved plan for PA-50');
  });

  // -------------------------------------------------------------------------
  // B. Full multi-round loop (Worker -> Reviewer R1 changes -> Rework same worker
  //    -> Reviewer R2 approved -> Jira finalized), cross-family custom provider,
  //    and budget > 3 actions
  // -------------------------------------------------------------------------

  it('drives worker -> reviewer R1 -> rework on same worker -> reviewer R2 -> Jira finalization with zero intermediate webhooks', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let workerId = '';
    let regPrefix = '';

    sdkDecisionForPrompt = ({ prompt, options }) => {
      if (prompt.includes('Implement PA-42')) {
        return {
          mode: 'complete',
          text: 'Implemented PA-42 initial commit.',
          onPrompt: (cwd) => commitFile(cwd, 'feature.ts', 'export const v = 1;\n', '[PA-42] initial'),
        };
      }
      if (prompt.includes('Review round 1')) {
        return {
          mode: 'complete',
          text: 'Blocking findings:\n- feature.ts should export v = 2.\n\nNits:\n- none',
        };
      }
      if (prompt.includes('Fix round 1 findings')) {
        return {
          mode: 'complete',
          text: 'Updated feature.ts to v = 2 and committed.',
          onPrompt: (cwd) => commitFile(cwd, 'feature.ts', 'export const v = 2;\n', '[PA-42] fix review'),
        };
      }
      if (prompt.includes('Review round 2')) {
        expect(options.permissionMode).toBe('bypassPermissions');
        return {
          mode: 'complete',
          text: 'Looks good — blocking findings resolved, no further issues.',
        };
      }
      return { mode: 'complete', text: 'ok' };
    };

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        // Turn 1: get_review_loop -> start worker -> end turn
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && lastTool) {
          ledger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: String(ledger.workerAgent),
            model: String(ledger.workerModel),
            prompt: 'Implement PA-42.',
          });
        }
        if (step === 2 && lastTool) {
          workerId = String((JSON.parse(lastTool) as { id: string }).id);
          step = 3;
          return textReply('Worker started; ending turn to wait for completion.');
        }
        // Turn 2 (woken by worker): start reviewer round 1 -> end turn
        if (step === 3) {
          step = 4;
          const sel = ledger?.selectedReviewer as { agent: string; model?: string };
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: sel.agent,
            model: sel.model,
            prompt: 'Review round 1 of PA-42.',
          });
        }
        if (step === 4) {
          step = 5;
          return textReply('Reviewer round 1 started; ending turn.');
        }
        // Turn 3 (woken by reviewer R1): comment Round 1/3 -> send_instruction to SAME worker -> end turn
        if (step === 5) {
          step = 6;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_add_comment'),
            arguments: { issue_key: 'PA-42', comment: 'Round 1/3 review: export v = 2.' },
          });
        }
        if (step === 6) {
          step = 7;
          return toolCallReply('send_instruction', {
            sessionId: workerId,
            prompt: 'Fix round 1 findings: export v = 2.',
          });
        }
        if (step === 7) {
          step = 8;
          return textReply('Sent rework instructions to worker; ending turn.');
        }
        // Turn 4 (woken by worker rework): start reviewer round 2 (4th action — exceeds default 3-action cap!)
        if (step === 8) {
          step = 9;
          const sel = ledger?.selectedReviewer as { agent: string; model?: string };
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: sel.agent,
            model: sel.model,
            prompt: 'Review round 2 of PA-42.',
          });
        }
        if (step === 9) {
          step = 10;
          return textReply('Reviewer round 2 started; ending turn.');
        }
        // Turn 5 (woken by reviewer R2 approved): post final comment, transition In Review, remove agent-ready
        if (step === 10) {
          step = 11;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_add_comment'),
            arguments: { issue_key: 'PA-42', comment: 'Approved after 2 review rounds.' },
          });
        }
        if (step === 11) {
          step = 12;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_transition_issue'),
            arguments: { issue_key: 'PA-42', status: 'In Review' },
          });
        }
        if (step === 12) {
          step = 13;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: { issue_key: 'PA-42', labels: ['ai-review', 'approve'] },
          });
        }
        return textReply('Review loop complete for PA-42.');
      },
    });
    regPrefix = h.mcpRegistryId!;

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-42', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d.statusCode).toBe(202);
    const deliveryId = d.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      15_000,
    );

    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-42');
    expect(loop).not.toBeNull();
    expect(loop?.state).toBe('completed');
    expect(loop?.round).toBe(2);
    expect(loop?.max_rounds).toBe(3);
    expect(loop?.actions_used).toBe(4);
    expect(loop?.max_actions).toBe(8);
    expect(loop?.last_reviewer_family).toBe('openai');
    expect(loop?.workers_skip_permissions).toBe(1);

    // Cross-family reviewer chosen from priority list (skipping same-family claude).
    const sel = ledger?.selectedReviewer as { agent: string; family: string; sameFamily: boolean };
    expect(sel.agent).toBe(h.openaiProviderId);
    expect(sel.family).toBe('openai');
    expect(sel.sameFamily).toBe(false);

    // Worker reused the exact same conversation for initial work + Round 2 rework.
    expect(sdkCallRecords).toHaveLength(3); // 1 worker + 2 reviewer sessions
    expect(sdkCallRecords[0]?.prompts).toHaveLength(2);
    expect(sdkCallRecords[0]?.prompts[0]).toContain('Implement PA-42.');
    expect(sdkCallRecords[0]?.prompts[1]).toContain('Fix round 1 findings');
    expect(sdkCallRecords[0]?.options.permissionMode).toBe('bypassPermissions');

    // Worker and reviewer sessions explicitly disclose skipPermissionsEnabled.
    expect(h.app.context.sessions.find(loop!.worker_session_id!)?.skipPermissionsEnabled).toBe(true);
    expect(h.app.context.sessions.find(loop!.reviewer_session_id!)?.skipPermissionsEnabled).toBe(true);

    // Jira MCP calls executed: Round 1 comment, final comment, In Review transition, label update keeping ai-review.
    expect(mcpServer?.calls.map((c) => c.tool)).toEqual([
      'jira_add_comment',
      'jira_add_comment',
      'jira_transition_issue',
      'jira_update_issue',
    ]);
    expect(mcpServer?.calls[2]?.args).toEqual({ issue_key: 'PA-42', status: 'In Review' });
    expect(mcpServer?.calls[3]?.args).toEqual({
      issue_key: 'PA-42',
      labels: ['ai-review', 'approve'],
    });
  });

  // -------------------------------------------------------------------------
  // C. Same-model-family fallback enforces bold warning opening line
  // -------------------------------------------------------------------------

  it('opens same-model-family reviews with the bold warning line even if the reviewer omits it', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let wakeMessageToOrch = '';

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review same-family')) {
        // Deliberately omit the warning line to verify server-side enforcement!
        return { mode: 'complete', text: 'Looks good, no blocking issues.' };
      }
      return { mode: 'complete', text: 'Worker done.' };
    };

    const h = await setupHarness({
      createOpenAiCustomProvider: false,
      reviewLoopOverrides: {
        reviewers: [{ agent: 'claude', model: 'claude-sonnet-4-6' }],
      },
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && lastTool) {
          ledger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-51.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        if (step === 3) {
          step = 4;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: 'claude',
            model: 'claude-sonnet-4-6',
            prompt: 'Review same-family PA-51.',
          });
        }
        if (step === 4) {
          step = 5;
          return textReply('Waiting on reviewer.');
        }
        // Turn 3: capture wake prompt delivered from reviewer mailbox
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        wakeMessageToOrch = String(lastUser?.content ?? '');
        return textReply('Done.');
      },
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-51', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    const expectedWarning =
      '**⚠ Same-model-family review: claude (claude-sonnet-4-6) reviews claude (claude-sonnet-4-6).**';
    // Reviewer prompt received the instruction, AND mailbox summary prepended the bold warning.
    expect(sdkCallRecords[1]?.prompts[0]).toContain(expectedWarning);
    expect(wakeMessageToOrch).toContain(expectedWarning);
  });

  // -------------------------------------------------------------------------
  // D. Server-enforced maxRounds refusal + human reset on re-adding agent-ready
  // -------------------------------------------------------------------------

  it('refuses reviewer round max+1 (with or without role) and send_instruction to reviewer, then resets on a fresh human event', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let reviewerId = '';
    const refusals: string[] = [];

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      reviewLoopOverrides: { maxRounds: 1 },
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && lastTool) {
          ledger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-52.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        if (step === 3) {
          step = 4;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: h.openaiProviderId!,
            model: 'gpt-5.4',
            prompt: 'Review round 1.',
          });
        }
        if (step === 4 && lastTool) {
          reviewerId = String((JSON.parse(lastTool) as { id: string }).id);
          step = 5;
          return textReply('Waiting on reviewer.');
        }
        // Round 1 finished; now try 3 forbidden calls:
        // (1) start_subagent_session with role: reviewer past maxRounds
        if (step === 5) {
          step = 6;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: h.openaiProviderId!,
            prompt: 'Illegal round 2 with explicit role.',
          });
        }
        // (2) start_subagent_session with role OMITTED (cannot evade maxRounds!)
        if (step === 6 && lastTool) {
          refusals.push(lastTool);
          step = 7;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            path: String(ledger?.worktreeCwd),
            agent: h.openaiProviderId!,
            prompt: 'Illegal round 2 with omitted role.',
          });
        }
        // (3) send_instruction targeting the reviewer session
        if (step === 7 && lastTool) {
          refusals.push(lastTool);
          step = 8;
          return toolCallReply('send_instruction', {
            sessionId: reviewerId,
            prompt: 'Sneaky follow-up to reviewer.',
          });
        }
        if (step === 8 && lastTool) {
          refusals.push(lastTool);
          step = 9;
          return textReply('Max rounds reached; finalizing ticket.');
        }
        // Second loop after human re-adds agent-ready: inspect ledger to confirm reset!
        if (step === 9) {
          step = 10;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 10 && lastTool) {
          ledger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 11;
          return textReply('Fresh loop verified.');
        }
        return textReply('Done.');
      },
    });

    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-52', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d1.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(refusals).toHaveLength(3);
    expect(refusals[0]).toMatch(/maximum of 1 review round/i);
    expect(refusals[1]).toMatch(/maximum of 1 review round/i);
    expect(refusals[2]).toMatch(/do not use send_instruction on a reviewer session/i);
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-52')?.state).toBe('max_rounds_reached');
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-52')?.round).toBe(1);

    // Human event re-adding `agent-ready` resets `round` and `actionsUsed` to 0.
    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-52',
        labels: ['ai-review', 'agent-ready', 'approve'],
        actor: 'Stone Shi',
      }),
    );
    expect(d2.statusCode).toBe(202);
    expect(d2.json().status, d2.body).toBe('running');
    await waitFor(() => {
      const row = readWebhookDelivery(h.app.db, d2.json().deliveryId as string);
      if (row?.status === 'failed') throw new Error(`d2 failed: ${row.reason}`);
      return row?.status === 'succeeded';
    }, 10_000);
    expect(ledger?.round).toBe(0);
    expect(ledger?.actionsUsed).toBe(0);
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-52')?.state).toBe('completed');
  });

  // -------------------------------------------------------------------------
  // E. Read-only reviewer check halts loop on working-tree dirty OR HEAD commit
  // -------------------------------------------------------------------------

  it.each([
    { label: 'uncommitted file modification', mutate: (cwd: string) => fs.writeFileSync(path.join(cwd, 'oops.txt'), 'dirty\n') },
    { label: 'new commit changing HEAD', mutate: (cwd: string) => commitFile(cwd, 'oops.txt', 'committed\n', 'bad reviewer commit') },
  ])('halts loop, emits error notice & push, and settles delivery as failed when reviewer makes $label', async ({ mutate }) => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    const pushed: PushPayload[] = [];

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review PA-53')) {
        return {
          mode: 'complete',
          text: 'I went ahead and edited a file for you!',
          onPrompt: (cwd) => mutate(cwd),
        };
      }
      return { mode: 'complete', text: 'Worker finished.' };
    };

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && lastTool) {
          ledger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-53.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        if (step === 3) {
          step = 4;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: h.openaiProviderId!,
            prompt: 'Review PA-53.',
          });
        }
        if (step === 4) {
          step = 5;
          return textReply('Waiting on reviewer.');
        }
        throw new Error('Orchestrator MUST NOT be woken after reviewer_modified_tree!');
      },
    });

    vi.spyOn(h.app.context.push, 'send').mockImplementation(async (payload) => {
      pushed.push(payload);
      return { sent: 1, removed: 0 };
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-53', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    const deliveryId = d.json().deliveryId as string;

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'failed',
      10_000,
    );

    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-53');
    expect(loop?.state).toBe('reviewer_modified_tree');
    expect(loop?.error).toMatch(/Reviewer modified the working tree/i);

    // Orchestrator chat received an error notice and was NOT woken again.
    const history = (
      await get(h.app, `/api/planner/chats/${loop!.orchestrator_chat_id}/history`)
    ).json().events as Array<{ kind: string; level?: string; text?: string }>;
    expect(
      history.some(
        (e) =>
          e.kind === 'notice' &&
          e.level === 'error' &&
          e.text?.includes('Reviewer modified the working tree'),
      ),
    ).toBe(true);
    expect(step).toBe(5);

    // Web Push notification was sent with privacy-safe content (issue key only, no diff).
    expect(pushed.some((p) => p.body.includes('PA-53') && p.body.includes('modified the working tree'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // F. Orchestrator tool subset restriction & workersInheritSkipPermissions: false
  // -------------------------------------------------------------------------

  it('restricts orchestrator tools (blocks bash, write_file, non-Jira mutating MCP) and keeps workers non-skip-permissions by default', async () => {
    let step = 0;
    let offeredTools: string[] = [];
    let regPrefix = '';
    const toolResults: string[] = [];

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      reviewLoopOverrides: {
        workersInheritSkipPermissions: false,
      },
      llmHandler: (req) => {
        if (step === 0) {
          offeredTools = (req.tools ?? []).map((tool) => tool.function.name);
          step = 1;
          // Attempt calling forbidden `bash`
          return toolCallReply('bash', { command: 'echo pwned' });
        }
        const lastTool = lastToolContent(req);
        if (step === 1 && lastTool) {
          toolResults.push(lastTool);
          step = 2;
          // Attempt calling forbidden non-Jira mutating MCP tool `delete_thing`
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'delete_thing'),
            arguments: { id: '42' },
          });
        }
        if (step === 2 && lastTool) {
          toolResults.push(lastTool);
          step = 3;
          // Allowed: read-only MCP tool `echo`
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'echo'),
            arguments: { text: 'hello' },
          });
        }
        if (step === 3 && lastTool) {
          toolResults.push(lastTool);
          step = 4;
          // Allowed: Jira MCP tool `jira_add_comment` (pre-approved by orchestrator skipToolApprovalsEnabled)
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_add_comment'),
            arguments: { issue_key: 'PA-54', comment: 'Starting review loop.' },
          });
        }
        if (step === 4 && lastTool) {
          toolResults.push(lastTool);
          step = 5;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 5 && lastTool) {
          const ledger = JSON.parse(lastTool) as { worktreeCwd: string };
          step = 6;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: ledger.worktreeCwd,
            agent: 'claude',
            prompt: 'Implement PA-54.',
          });
        }
        if (step === 6) {
          step = 7;
          return textReply('Waiting on worker.');
        }
        return textReply('Done.');
      },
    });
    regPrefix = h.mcpRegistryId!;

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-54', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    // `bash` and `write_file` are never advertised to an orchestrator chat; `get_review_loop` IS.
    expect(offeredTools).toContain('get_review_loop');
    expect(offeredTools).toContain('start_subagent_session');
    expect(offeredTools).toContain('send_instruction');
    expect(offeredTools).not.toContain('bash');
    expect(offeredTools).not.toContain('write_file');

    // Forbidden `bash` and `delete_thing` were refused; `echo` and `jira_add_comment` ran.
    expect(toolResults[0]).toMatch(/not available in review-loop/i);
    expect(toolResults[1]).toMatch(/limited to subagent tools, Jira MCP tools, and read-only tools/i);
    expect(toolResults[2]).toContain('echo:hello');
    expect(toolResults[3]).toContain('commented on PA-54');
    expect(mcpServer?.calls.some((c) => c.tool === 'delete_thing')).toBe(false);

    // Worker did NOT inherit skipPermissions because `workersInheritSkipPermissions` is false.
    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-54');
    expect(loop?.workers_skip_permissions).toBe(0);
    expect(h.app.context.sessions.find(loop!.worker_session_id!)?.skipPermissionsEnabled).toBe(false);
    expect(sdkCallRecords[0]?.options.permissionMode).not.toBe('bypassPermissions');
  });

  // -------------------------------------------------------------------------
  // G. PA-197 echo handling during live loop AND post-settle grace window
  // -------------------------------------------------------------------------

  it('treats orchestrator Jira activity as echo while live and within post-settle grace, while allowing human events', async () => {
    let step = 0;
    let workerStarted = false;

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Implement PA-55')) {
        workerStarted = true;
        return { mode: 'hang', text: 'Worker complete.' };
      }
      return { mode: 'complete', text: 'ok' };
    };

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && lastTool) {
          const ledger = JSON.parse(lastTool) as { worktreeCwd: string };
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: ledger.worktreeCwd,
            agent: 'claude',
            prompt: 'Implement PA-55.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        return textReply('Loop finished.');
      },
    });

    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-55', labels: ['ai-review', 'agent-ready', 'approve'], actor: 'Stone Shi' }),
    );
    const d1Id = d1.json().deliveryId as string;
    await waitFor(() => workerStarted, 10_000);

    // While loop is live, a bot-authored Jira event (orchestrator's comment/transition) is filtered as echo.
    const echoLive = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-55',
        labels: ['ai-review', 'agent-ready', 'approve'],
        actor: 'Bamboozen',
        commentBody: 'Round 1/3 review',
        commentAuthor: 'Bamboozen',
      }),
    );
    expect(echoLive.statusCode).toBe(202);
    expect(echoLive.json().status).toBe('filtered');
    expect(echoLive.json().reason).toMatch(/echo/i);

    // Finish the loop.
    sdkCallRecords[0]!.release({ text: 'Worker complete.' });
    await waitFor(() => readWebhookDelivery(h.app.db, d1Id)?.status === 'succeeded', 10_000);

    // Right after settle (within echoGraceSeconds), a bot-authored Jira event is STILL filtered as echo.
    const echoGrace = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-55',
        labels: ['ai-review', 'agent-ready', 'approve'],
        actor: 'Bamboozen',
        commentBody: 'Approved after 1 round',
        commentAuthor: 'Bamboozen',
      }),
    );
    expect(echoGrace.statusCode).toBe(202);
    expect(echoGrace.json().status).toBe('filtered');
    expect(echoGrace.json().reason).toMatch(/echo/i);

    // A human re-adding `agent-ready` after settle is NOT an echo and starts a fresh loop.
    const humanRestart = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-55',
        labels: ['ai-review', 'agent-ready', 'approve'],
        actor: 'Stone Shi',
      }),
    );
    expect(humanRestart.statusCode).toBe(202);
    expect(humanRestart.json().status).toBe('running');
    await waitFor(
      () => readWebhookDelivery(h.app.db, humanRestart.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );
  });

  // -------------------------------------------------------------------------
  // H. PA-199 mid-loop server kill (SIGKILL) & restart survival
  // -------------------------------------------------------------------------

  it('survives a server SIGKILL mid-reviewer turn and finishes cleanly after restart (PA-199)', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-rl-restart-')));
    const dbPath = path.join(tmpDir, 'pocketagent.db');
    const wsRoot = path.join(tmpDir, 'ws');
    const project = path.join(wsRoot, 'project');
    fs.mkdirSync(project, { recursive: true });
    initGitRepo(project);

    const dbs: Db[] = [];
    const apps: TestApp[] = [];

    try {
      // ---- Phase 1: run worker -> start reviewer -> reviewer hangs mid-turn ----
      let p1Step = 0;
      let p1Ledger: Record<string, unknown> | null = null;
      let reviewerRunning = false;

      sdkDecisionForPrompt = ({ prompt }) => {
        if (prompt.includes('Review PA-99')) {
          reviewerRunning = true;
          return { mode: 'hang', text: 'Should be interrupted by crash.' };
        }
        return {
          mode: 'complete',
          text: 'Worker committed PA-99.',
          onPrompt: (cwd) => commitFile(cwd, 'p99.ts', 'export const p99 = true;\n', '[PA-99] impl'),
        };
      };

      const db1 = openDatabase(dbPath);
      dbs.push(db1);
      const h1 = await setupHarness({
        existingDb: db1,
        workspace: { root: wsRoot, project },
        skipInitGit: true,
        createOpenAiCustomProvider: true,
        llmHandler: (req) => {
          const lastTool = lastToolContent(req);
          if (p1Step === 0) {
            p1Step = 1;
            return toolCallReply('get_review_loop', {});
          }
          if (p1Step === 1 && lastTool) {
            p1Ledger = JSON.parse(lastTool) as Record<string, unknown>;
            p1Step = 2;
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'worker',
              path: String(p1Ledger.worktreeCwd),
              agent: 'claude',
              prompt: 'Implement PA-99.',
            });
          }
          if (p1Step === 2) {
            p1Step = 3;
            return textReply('Waiting on worker.');
          }
          if (p1Step === 3) {
            p1Step = 4;
            return toolCallReply('start_subagent_session', {
              kind: 'coding_agent',
              role: 'reviewer',
              path: String(p1Ledger?.worktreeCwd),
              agent: h1.openaiProviderId!,
              model: 'gpt-5.4',
              prompt: 'Review PA-99.',
            });
          }
          return textReply('Waiting on reviewer.');
        },
      });
      apps.push(h1.app);
      t = undefined; // managed in try/finally

      const d = await deliver(
        h1.app,
        h1.slug,
        h1.secret,
        jiraPayload({ key: 'PA-99', labels: ['ai-review', 'agent-ready', 'approve'] }),
      );
      expect(d.statusCode).toBe(202);
      const deliveryId = d.json().deliveryId as string;

      await waitFor(() => reviewerRunning, 10_000);
      await waitFor(
        () => readReviewLoop(db1, h1.hookId, 'PA-99')?.state === 'awaiting_reviewer',
        5_000,
      );
      const preCrashLoop = readReviewLoop(db1, h1.hookId, 'PA-99')!;
      expect(preCrashLoop.reviewer_baseline_head).toBeTruthy();

      // Take a true SIGKILL snapshot before tearing down Phase 1 app.
      db1.pragma('wal_checkpoint(TRUNCATE)');
      const snapPath = path.join(tmpDir, 'crash-snapshot.db');
      fs.copyFileSync(dbPath, snapPath);
      await h1.app.app.close();
      db1.close();

      // ---- Phase 2: reboot on crash snapshot; reviewer resumes and finishes ----
      sdkDecisionForPrompt = () => ({
        mode: 'complete',
        text: 'Resumed reviewer: looks good, no blocking findings.',
      });

      let p2Step = 0;
      let p2Ledger: Record<string, unknown> | null = null;
      const p2Fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as LlmRequestBody;
        const lastTool = lastToolContent(parsed);
        if (p2Step === 0) {
          p2Step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (p2Step === 1 && lastTool) {
          p2Ledger = JSON.parse(lastTool) as Record<string, unknown>;
          p2Step = 2;
          return textReply('PA-99 approved after restart recovery.');
        }
        return textReply('Done.');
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

      // Delivery survived boot recovery and finishes cleanly as succeeded.
      await waitFor(
        () => readWebhookDelivery(db2, deliveryId)?.status === 'succeeded',
        15_000,
      );

      const postLoop = readReviewLoop(db2, h1.hookId, 'PA-99')!;
      expect(postLoop.state).toBe('completed');
      expect(postLoop.round).toBe(1);
      expect(p2Ledger?.round).toBe(1);
      expect(p2Ledger?.workerSessionId).toBe(preCrashLoop.worker_session_id);
      expect(p2Ledger?.issueKey).toBe('PA-99');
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
