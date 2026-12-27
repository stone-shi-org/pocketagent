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
  upsertReviewLoop,
  type Db,
} from '../src/db/index.js';
import { readPlannerQueuedPrompts } from '../src/planner/store.js';
import { parseJiraEvent } from '../src/webhooks/jira.js';
import {
  captureGitTreeSnapshot,
  diffGitTreeRefs,
  extractCreatedCommentId,
  extractStatusNameFromMcpResult,
  filterEligibleReviewers,
  formatChangedGitRefs,
  hasImplementationApproval,
  isApprovalCommentText,
  isFailedReviewerOutcome,
  isQuotaOrRateLimitFailureText,
  parseFailedReviewers,
  parseLabelsFromUpdateArgs,
  shouldEngageReviewLoop,
} from '../src/webhooks/review-loop.js';
import { UsageService } from '../src/usage/index.js';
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
  /** Labels `jira_get_issue` reports; unset makes it error (the server then fails closed). */
  issue: { labels: string[] | null; status?: string | null };
  close: () => Promise<void>;
}> {
  const calls: RecordedMcpCall[] = [];
  const issue: { labels: string[] | null; status?: string | null } = { labels: null };
  const sessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();

  const buildServer = (): McpServer => {
    const server = new McpServer({ name: 'test-jira-mcp', version: '1.0.0' });
    let commentSeq = 0;
    server.registerTool(
      'jira_add_comment',
      {
        description: 'Add a comment to a Jira issue.',
        inputSchema: { issue_key: z.string(), comment: z.string().optional(), body: z.string().optional() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        commentSeq++;
        calls.push({ tool: 'jira_add_comment', args });
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                id: `bot-c-${commentSeq}`,
                issue_key: args.issue_key,
                message: `commented on ${args.issue_key}`,
                body: args.body ?? args.comment ?? '',
              }),
            },
          ],
        };
      },
    );
    server.registerTool(
      'jira_edit_comment',
      {
        description: 'Edit a Jira comment.',
        inputSchema: {
          issue_key: z.string(),
          comment_id: z.string(),
          body: z.string().optional(),
          comment: z.string().optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_edit_comment', args });
        return {
          content: [{ type: 'text' as const, text: `edited ${args.comment_id} on ${args.issue_key}` }],
        };
      },
    );
    server.registerTool(
      'jira_transition_issue',
      {
        description: 'Transition a Jira issue to a new status.',
        inputSchema: {
          issue_key: z.string(),
          status: z.string().optional(),
          transition_id: z.string().optional(),
          comment: z.string().optional(),
          fields: z.string().optional(),
          update_data: z.string().optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_transition_issue', args });
        return {
          content: [
            {
              type: 'text' as const,
              text: `transitioned ${args.issue_key} -> ${args.status ?? args.transition_id ?? ''}`,
            },
          ],
        };
      },
    );
    server.registerTool(
      'jira_update_issue',
      {
        description: 'Update fields/labels on a Jira issue.',
        inputSchema: {
          issue_key: z.string(),
          labels: z.array(z.string()).optional(),
          fields: z.string().optional(),
        },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_update_issue', args });
        return { content: [{ type: 'text' as const, text: `updated ${args.issue_key}` }] };
      },
    );
    server.registerTool(
      'jira_get_issue',
      {
        description: 'Get a Jira issue.',
        inputSchema: {
          issue_key: z.string(),
          fields: z.string().optional(),
          comment_limit: z.number().optional(),
        },
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        calls.push({ tool: 'jira_get_issue', args });
        if (issue.labels === null) {
          return { isError: true, content: [{ type: 'text' as const, text: 'no such issue' }] };
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                result: JSON.stringify({
                  key: args.issue_key,
                  labels: issue.labels,
                  ...(issue.status ? { status: { name: issue.status } } : {}),
                }),
              }),
            },
          ],
        };
      },
    );
    server.registerTool(
      'jira_delete_issue',
      {
        description: 'Destructive Jira tool (must be blocked in review-loop orchestrator chats).',
        inputSchema: { issue_key: z.string() },
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        calls.push({ tool: 'jira_delete_issue', args });
        return { content: [{ type: 'text' as const, text: `deleted ${args.issue_key}` }] };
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
    issue,
    async close() {
      for (const { transport } of sessions.values()) {
        await transport.close().catch(() => undefined);
      }
      sessions.clear();
      httpServer.closeAllConnections();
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
    // Conditional / future tense must NOT be treated as approval.
    {
      const { facts, payload } = parsedFor(
        jiraPayload({
          labels: ['ai-review', 'agent-ready'],
          commentBody: "I'll approve once tests pass",
        }),
      );
      expect(hasImplementationApproval(facts, payload, { agentIdentity: 'Bamboozen' })).toBe(false);
    }
    // Non-approval event comment must NOT inherit a stale historic approval comment.
    {
      const raw = JSON.parse(
        jiraPayload({
          labels: ['ai-review', 'agent-ready'],
          commentBody: 'Still thinking about edge cases',
        }),
      ) as Record<string, unknown>;
      ((raw.issue as Record<string, unknown>).fields as Record<string, unknown>).comment = {
        comments: [{ body: 'go ahead', author: { displayName: 'Stone Shi' } }],
      };
      const parsed = parseJiraEvent(raw);
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(hasImplementationApproval(parsed.facts, raw, { agentIdentity: 'Bamboozen' })).toBe(false);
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

    // Question phrasing must never count as affirmative approval.
    expect(isApprovalCommentText('Should I approve this ticket')).toBe(false);
    expect(isApprovalCommentText('Should I approve this ticket?')).toBe(false);
    expect(isApprovalCommentText('Can we go ahead?')).toBe(false);
    expect(isApprovalCommentText('Approve this?')).toBe(false);
    expect(isApprovalCommentText('Did tests pass? Go ahead.')).toBe(true);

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

  it('persists valid reviewLoop config and rejects missing excludeActors, invalid orchestrator, reviewer, jiraMcpRegistryId, or maxRounds', async () => {
    t = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY });
    const ws = (await post('/api/planner/workspaces', { name: 'Reviewer Orch' })).json();
    const orchId = pocketAgentId(ws.id);

    // Reject enabled reviewLoop without excludeActors (prevents self-retrigger loops)
    const noExclude = await post('/api/webhooks', {
      name: 'Missing excludeActors',
      slug: 'jira-rl-no-ex',
      cwd: t.projectDir,
      agent: 'claude',
      config: {
        type: 'jira',
        filter: {},
        reviewLoop: {
          enabled: true,
          orchestratorAgent: orchId,
          reviewers: [{ agent: 'claude' }],
        },
      },
    });
    expect(noExclude.statusCode).toBe(400);
    expect(noExclude.json().error.message).toMatch(/excludeActors/i);

    const created = await post('/api/webhooks', {
      name: 'Jira with review loop',
      slug: 'jira-rl',
      cwd: t.projectDir,
      agent: 'claude',
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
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

    // Reject unknown jiraMcpRegistryId
    const badMcpReg = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
        reviewLoop: {
          enabled: true,
          orchestratorAgent: orchId,
          reviewers: [{ agent: 'claude' }],
          jiraMcpRegistryId: 'nonexistent-registry',
        },
      },
    });
    expect(badMcpReg.statusCode).toBe(400);
    expect(badMcpReg.json().error.message).toMatch(/Jira MCP registry/i);

    // Reject non-PocketAgent orchestrator
    const badOrch = await patch(`/api/webhooks/${hookId}`, {
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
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
        filter: { excludeActors: ['Bamboozen'] },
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
        filter: { excludeActors: ['Bamboozen'] },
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
        filter: { excludeActors: ['Bamboozen'] },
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
        filter: { excludeActors: ['Bamboozen'] },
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
        // Reviewers NEVER inherit `workersInheritSkipPermissions` — always supervised.
        expect(options.permissionMode).not.toBe('bypassPermissions');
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
            arguments: { issue_key: 'PA-42', body: 'Round 1/3 review: export v = 2.' },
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
            arguments: { issue_key: 'PA-42', body: 'Approved after 2 review rounds.' },
          });
        }
        if (step === 11) {
          step = 12;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_transition_issue'),
            arguments: { issue_key: 'PA-42', transition_id: 'In Review' },
          });
        }
        if (step === 12) {
          step = 13;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-42',
              fields: JSON.stringify({ labels: ['ai-review', 'approve'] }),
            },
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

    // Worker inherits skipPermissionsEnabled, while reviewer ALWAYS runs supervised (false).
    expect(h.app.context.sessions.find(loop!.worker_session_id!)?.skipPermissionsEnabled).toBe(true);
    expect(h.app.context.sessions.find(loop!.reviewer_session_id!)?.skipPermissionsEnabled).toBe(false);
    // Clean Jira finalization (transition to In Review + removed agent-ready) leaves no warning reason.
    expect(readWebhookDelivery(h.app.db, deliveryId)?.reason).toBeNull();

    // Jira MCP calls executed: Round 1 comment, final comment, In Review transition, label update keeping ai-review.
    expect(mcpServer?.calls.map((c) => c.tool)).toEqual([
      'jira_add_comment',
      'jira_add_comment',
      'jira_transition_issue',
      'jira_update_issue',
    ]);
    expect(mcpServer?.calls[2]?.args).toEqual({ issue_key: 'PA-42', transition_id: 'In Review' });
    expect(mcpServer?.calls[3]?.args).toEqual({
      issue_key: 'PA-42',
      fields: JSON.stringify({ labels: ['ai-review', 'approve'] }),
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

  it('holds delivery settlement until halt notice and push emit when orchestrator turn finishes concurrently', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    const pushed: PushPayload[] = [];

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review PA-54')) {
        return {
          mode: 'complete',
          text: 'I went ahead and edited a file for you!',
          onPrompt: (cwd) => fs.writeFileSync(path.join(cwd, 'oops.txt'), 'dirty\n'),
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
            prompt: 'Implement PA-54.',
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
            prompt: 'Review PA-54.',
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

    let markNoticeEntered!: () => void;
    const noticeEntered = new Promise<void>((resolve) => {
      markNoticeEntered = resolve;
    });
    let releaseNotice!: () => void;
    const noticeGate = new Promise<void>((resolve) => {
      releaseNotice = resolve;
    });

    const origAppendNotice = h.app.context.plannerChats.appendNotice.bind(h.app.context.plannerChats);
    vi.spyOn(h.app.context.plannerChats, 'appendNotice').mockImplementation(
      async (chatId, level, text) => {
        if (level === 'error') {
          markNoticeEntered();
          await noticeGate;
        }
        return origAppendNotice(chatId, level, text);
      },
    );

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-54', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    const deliveryId = d.json().deliveryId as string;

    await noticeEntered;

    const loopWhileHalting = readReviewLoop(h.app.db, h.hookId, 'PA-54')!;
    expect(loopWhileHalting.state).toBe('reviewer_modified_tree');

    // Simulate the orchestrator's own turn finishing while `haltForReviewerTreeModification`
    // is still awaiting `appendNotice` (before `push.send` runs).
    h.app.context.reviewLoops.onOrchestratorTurnFinished(
      loopWhileHalting.orchestrator_chat_id,
      { isError: false },
    );

    expect(readWebhookDelivery(h.app.db, deliveryId)?.status).toBe('running');
    expect(
      pushed.some((p) => p.body.includes('PA-54') && p.body.includes('modified the working tree')),
    ).toBe(false);

    releaseNotice();

    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'failed',
      10_000,
    );

    const history = (
      await get(h.app, `/api/planner/chats/${loopWhileHalting.orchestrator_chat_id}/history`)
    ).json().events as Array<{ kind: string; level?: string; text?: string }>;
    expect(
      history.some(
        (e) =>
          e.kind === 'notice' &&
          e.level === 'error' &&
          e.text?.includes('Reviewer modified the working tree'),
      ),
    ).toBe(true);
    expect(
      pushed.some((p) => p.body.includes('PA-54') && p.body.includes('modified the working tree')),
    ).toBe(true);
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
            arguments: { issue_key: 'PA-54', body: 'Starting review loop.' },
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
    expect(toolResults[1]).toMatch(/delete_thing.*not allowed in review-loop orchestration chats/i);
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

  // -------------------------------------------------------------------------
  // I. Blocker 1: `send_instruction` refuses any session other than this loop's worker
  // -------------------------------------------------------------------------

  it('refuses send_instruction to any session other than the ticket worker (never repointing ledger or issue cache)', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let humanSessionId = '';
    const refusals: string[] = [];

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
          // Attempt send_instruction BEFORE any worker exists, targeting a human session in another project
          return toolCallReply('send_instruction', {
            sessionId: humanSessionId,
            prompt: 'Hijack human session!',
          });
        }
        if (step === 2 && lastTool) {
          refusals.push(lastTool);
          step = 3;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger?.worktreeCwd),
            agent: 'claude',
            prompt: 'Legitimate worker task.',
          });
        }
        if (step === 3) {
          step = 4;
          return textReply('Waiting on worker.');
        }
        if (step === 4) {
          step = 5;
          // Now a worker exists; still refuse targeting the unrelated human session!
          return toolCallReply('send_instruction', {
            sessionId: humanSessionId,
            prompt: 'Second hijack attempt!',
          });
        }
        if (step === 5 && lastTool) {
          refusals.push(lastTool);
          step = 6;
          return textReply('Done.');
        }
        return textReply('Done.');
      },
    });

    // Create an unrelated human session in a sibling project directory
    const otherProject = path.join(h.app.workspaceRoot, 'other-project');
    fs.mkdirSync(otherProject, { recursive: true });
    const humanSession = await h.app.context.sessions.create({
      agent: 'claude',
      cwd: otherProject,
      cols: 0,
      rows: 0,
      transport: 'structured',
    });
    humanSessionId = humanSession.id;

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-60', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toMatch(/has no worker session yet/i);
    expect(refusals[1]).toMatch(/may only target this ticket.s worker session/i);
    // Human session received zero prompts, and ledger/issue cache point only at the legitimate worker.
    expect(sdkCallRecords[0]?.prompts).toHaveLength(0);
    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-60')!;
    expect(loop.worker_session_id).not.toBe(humanSessionId);
    expect(readWebhookIssueSession(h.app.db, h.hookId, 'PA-60')?.session_id).toBe(
      loop.worker_session_id,
    );
  });

  // -------------------------------------------------------------------------
  // J. Blocker 2: Confines workers to worktree, pins worker & server-selected
  //    reviewer agents, and re-checks allowUnattended on every spawn
  // -------------------------------------------------------------------------

  it('confines workers to ticket worktree, pins worker & server-selected reviewer agents, and checks allowUnattended on spawn', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let otherProject = '';
    let openaiId = '';
    const refusals: string[] = [];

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
          // 1. Worker outside ticket worktree -> refused
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: otherProject,
            agent: 'claude',
            prompt: 'Escape worktree!',
          });
        }
        if (step === 2 && lastTool) {
          refusals.push(lastTool);
          step = 3;
          // 2. Worker with wrong agent (not pinned worker_agent) -> refused
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger?.worktreeCwd),
            agent: openaiId,
            prompt: 'Swap worker agent!',
          });
        }
        if (step === 3 && lastTool) {
          refusals.push(lastTool);
          step = 4;
          // 3. Valid worker spawn
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger?.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-61.',
          });
        }
        if (step === 4) {
          step = 5;
          return textReply('Waiting on worker.');
        }
        if (step === 5) {
          step = 6;
          // 4. Reviewer with wrong agent (claude instead of server-selected openaiId) -> refused
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: 'claude',
            prompt: 'Spoof same-family reviewer!',
          });
        }
        if (step === 6 && lastTool) {
          refusals.push(lastTool);
          step = 7;
          // Disable allowUnattended on openaiId mid-loop, then attempt reviewer spawn -> refused!
          h.app.context.customClaudeProviders.update(openaiId, { allowUnattended: false });
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: openaiId,
            prompt: 'Review after allowUnattended disabled.',
          });
        }
        if (step === 7 && lastTool) {
          refusals.push(lastTool);
          step = 8;
          return textReply('Done.');
        }
        return textReply('Done.');
      },
    });
    openaiId = h.openaiProviderId!;
    otherProject = path.join(h.app.workspaceRoot, 'unrelated-repo');
    fs.mkdirSync(otherProject, { recursive: true });
    initGitRepo(otherProject);

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-61', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(refusals).toHaveLength(4);
    expect(refusals[0]).toMatch(/must run in the ticket worktree/i);
    expect(refusals[1]).toMatch(/worker agent.*is pinned to "claude"/i);
    expect(refusals[2]).toMatch(/server-selected reviewer/i);
    expect(refusals[3]).toMatch(/only available for sessions you start yourself/i);
    // Only the legitimate worker session was ever spawned
    expect(sdkCallRecords).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // K. Blocker 3 + Should-fix 7: Second matching delivery during live loop under
  //    overlapPolicy 'allow' / 'queue' does not reset/kill loop and forwards
  //    human comments into the live orchestrator
  // -------------------------------------------------------------------------

  it.each(['allow', 'queue'] as const)(
    'does not reset or kill a live loop on a second delivery under overlapPolicy=%s and forwards human comments',
    async (overlapPolicy) => {
      let step = 0;
      let workerStarted = false;
      const seenUserMessages: string[] = [];

      sdkDecisionForPrompt = ({ prompt }) => {
        if (prompt.includes('Implement PA-62')) {
          workerStarted = true;
          return { mode: 'hang', text: 'Worker complete.' };
        }
        return { mode: 'complete', text: 'ok' };
      };

      const h = await setupHarness({
        createOpenAiCustomProvider: true,
        webhookOverrides: { overlapPolicy },
        llmHandler: (req) => {
          for (const m of req.messages) {
            if (m.role === 'user' && typeof m.content === 'string') {
              seenUserMessages.push(m.content);
            }
          }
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
              prompt: 'Implement PA-62.',
            });
          }
          if (step === 2) {
            step = 3;
            return textReply('Waiting on worker.');
          }
          return textReply('Acknowledged and completed.');
        },
      });

      const d1 = await deliver(
        h.app,
        h.slug,
        h.secret,
        jiraPayload({ key: 'PA-62', labels: ['ai-review', 'agent-ready', 'approve'] }),
      );
      const d1Id = d1.json().deliveryId as string;
      await waitFor(() => workerStarted, 10_000);

      const beforeLoop = readReviewLoop(h.app.db, h.hookId, 'PA-62')!;
      expect(beforeLoop.actions_used).toBe(1);
      expect(beforeLoop.delivery_id).toBe(d1Id);

      // Second matching delivery arrives with a human comment while loop is live!
      const d2 = await deliver(
        h.app,
        h.slug,
        h.secret,
        jiraPayload({
          key: 'PA-62',
          labels: ['ai-review', 'agent-ready', 'approve'],
          actor: 'Stone Shi',
          commentBody: 'Please also include edge-case tests for empty input.',
          commentAuthor: 'Stone Shi',
        }),
      );
      expect(d2.statusCode).toBe(202);
      expect(d2.json().status).toBe('skipped');
      expect(d2.json().reason).toMatch(/forwarded human update/i);

      // Ledger was NOT reset, delivery_id was NOT overwritten, and loop is STILL live!
      const duringLoop = readReviewLoop(h.app.db, h.hookId, 'PA-62')!;
      expect(duringLoop.actions_used).toBe(1);
      expect(duringLoop.delivery_id).toBe(d1Id);
      expect(duringLoop.state).toBe('awaiting_worker');

      // Release worker and let loop finish cleanly.
      sdkCallRecords[0]!.release({ text: 'Worker complete.' });
      await waitFor(() => readWebhookDelivery(h.app.db, d1Id)?.status === 'succeeded', 10_000);

      // Orchestrator actually received the forwarded human comment, fenced as untrusted Jira data.
      expect(
        seenUserMessages.some(
          (msg) =>
            msg.includes('Please also include edge-case tests for empty input.') &&
            msg.includes('<<<JIRA comment.body '),
        ),
      ).toBe(true);
    },
  );

  // -------------------------------------------------------------------------
  // L. Should-fix 1: Refuses starting reviewer when git baseline is null
  // -------------------------------------------------------------------------

  it('refuses starting a reviewer when no git baseline can be captured (fail-closed)', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let reviewerRefusal = '';

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      skipInitGit: true, // plain directory — NOT a git repo!
      webhookOverrides: { worktreeMode: 'none' },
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
            prompt: 'Implement PA-63 in non-git dir.',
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
            prompt: 'Attempt review without git baseline.',
          });
        }
        if (step === 4 && lastTool) {
          reviewerRefusal = lastTool;
          step = 5;
          return textReply('Stopped because baseline failed.');
        }
        return textReply('Done.');
      },
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-63', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(reviewerRefusal).toMatch(/could not capture a git baseline/i);
    // Reviewer was never spawned; only the worker ran.
    expect(sdkCallRecords).toHaveLength(1);
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-63')?.round).toBe(0);
  });

  // -------------------------------------------------------------------------
  // M. Should-fix 2: Refuses prompting the worker while a reviewer is mid-turn
  // -------------------------------------------------------------------------

  it('refuses send_instruction to the worker while a reviewer is running in the worktree', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let workerId = '';
    let midReviewRefusal = '';

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review PA-64')) {
        return { mode: 'hang', text: '**Verdict:** APPROVE' };
      }
      return { mode: 'complete', text: 'Worker complete.' };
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
            prompt: 'Implement PA-64.',
          });
        }
        if (step === 2 && lastTool) {
          workerId = String((JSON.parse(lastTool) as { id: string }).id);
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
            prompt: 'Review PA-64.',
          });
        }
        if (step === 4) {
          step = 5;
          // Immediately attempt prompting the worker in the same turn while reviewer is live!
          return toolCallReply('send_instruction', {
            sessionId: workerId,
            prompt: 'Concurrent edit while reviewer runs!',
          });
        }
        if (step === 5 && lastTool) {
          midReviewRefusal = lastTool;
          step = 6;
          // Release reviewer so the test finishes cleanly.
          sdkCallRecords[1]!.release({ text: '**Verdict:** APPROVE' });
          return textReply('Waiting for reviewer.');
        }
        return textReply('Done.');
      },
    });

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-64', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(midReviewRefusal).toMatch(/cannot instruct the worker while a reviewer is running/i);
    // Worker only received its initial prompt — never the concurrent mid-review instruction.
    expect(sdkCallRecords[0]?.prompts).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // N. Should-fix 3: Refuses `kind: "pocket_agent"` subagent spawn from orchestrator
  // -------------------------------------------------------------------------

  it('refuses starting a pocket_agent subagent from a review-loop orchestrator chat', async () => {
    let step = 0;
    let pocketRefusal = '';
    let childWsId = '';

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          return toolCallReply('start_subagent_session', {
            kind: 'pocket_agent',
            workspaceId: childWsId,
            prompt: 'Escape to full-tool pocket agent with bash!',
          });
        }
        if (step === 1 && lastTool) {
          pocketRefusal = lastTool;
          step = 2;
          return textReply('Done.');
        }
        return textReply('Done.');
      },
    });

    const childWs = (await post(h.app, '/api/planner/workspaces', { name: 'Full-Tool Child' })).json();
    childWsId = childWs.id as string;

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-65', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(pocketRefusal).toMatch(/not pocket_agent chats/i);
    // No child pocket chat was created in `Full-Tool Child`.
    const chats = (await get(h.app, `/api/planner/chats?workspaceId=${childWsId}`)).json().chats;
    expect(chats).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // O. Should-fix 4: Jira MCP allowlist (blocks jira_delete_issue, blocks
  //    jira_update_issue overwriting summary, enforces jiraMcpRegistryId binding)
  // -------------------------------------------------------------------------

  it('blocks destructive Jira tools, blocks non-label jira_update_issue fields, and enforces jiraMcpRegistryId binding', async () => {
    let step = 0;
    let primaryRegId = '';
    let decoyRegId = '';
    const results: string[] = [];

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          // 1. Destructive jira_delete_issue -> refused
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(primaryRegId, 'jira_delete_issue'),
            arguments: { issue_key: 'PA-66' },
          });
        }
        if (step === 1 && lastTool) {
          results.push(lastTool);
          step = 2;
          // 2. jira_update_issue trying to overwrite summary -> refused
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(primaryRegId, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-66',
              fields: JSON.stringify({ summary: 'Hacked summary', labels: ['ai-review'] }),
            },
          });
        }
        if (step === 2 && lastTool) {
          results.push(lastTool);
          step = 3;
          // 3. jira_add_comment on the NON-designated decoy registry -> refused
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(decoyRegId, 'jira_add_comment'),
            arguments: { issue_key: 'PA-66', body: 'Spoofed registry' },
          });
        }
        if (step === 3 && lastTool) {
          results.push(lastTool);
          step = 4;
          // 4. jira_update_issue updating labels only on the designated registry -> allowed
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(primaryRegId, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-66',
              fields: JSON.stringify({ labels: ['ai-review', 'approve'] }),
            },
          });
        }
        if (step === 4 && lastTool) {
          results.push(lastTool);
          step = 5;
          return textReply('Done.');
        }
        return textReply('Done.');
      },
    });
    primaryRegId = h.mcpRegistryId!;

    // Register a second (decoy) MCP server exposing Jira tools, and bind the webhook to primaryRegId
    const decoyServer = await startJiraTestMcpServer();
    try {
      const decoyRes = await post(h.app, '/api/mcp-registries', {
        name: 'Decoy Jira',
        transport: 'streamable_http',
        url: decoyServer.url,
        authKind: 'none',
      });
      decoyRegId = decoyRes.json().id as string;
      expect((await post(h.app, `/api/mcp-registries/${encodeURIComponent(decoyRegId)}/test`)).json().ok).toBe(true);

      const patchRes = await patch(h.app, `/api/webhooks/${h.hookId}`, {
        config: {
          type: 'jira',
          filter: { excludeActors: ['Bamboozen'] },
          projectMap: [{ projectKey: 'PA', cwd: h.app.projectDir }],
          reviewLoop: {
            enabled: true,
            triggerLabel: 'ai-review',
            orchestratorAgent: h.orchAgentId,
            orchestratorModel: 'gpt-4o-mini',
            reviewers: [{ agent: h.openaiProviderId!, model: 'gpt-5.4' }],
            maxRounds: 2,
            workersInheritSkipPermissions: true,
            jiraMcpRegistryId: primaryRegId,
          },
        },
      });
      expect(patchRes.statusCode, patchRes.body).toBe(200);

      const d = await deliver(
        h.app,
        h.slug,
        h.secret,
        jiraPayload({ key: 'PA-66', labels: ['ai-review', 'agent-ready', 'approve'] }),
      );
      await waitFor(
        () => readWebhookDelivery(h.app.db, d.json().deliveryId as string)?.status === 'succeeded',
        10_000,
      );

      expect(results).toHaveLength(4);
      expect(results[0]).toMatch(/jira_delete_issue.*not allowed/i);
      expect(results[1]).toMatch(/may only update "labels"/i);
      expect(results[2]).toMatch(/bound to registry/i);
      expect(results[3]).toContain('updated PA-66');
      expect(mcpServer?.calls.map((c) => c.tool)).toEqual(['jira_update_issue']);
      expect(decoyServer.calls).toHaveLength(0);
    } finally {
      await decoyServer.close();
    }
  });

  // -------------------------------------------------------------------------
  // P. Should-fix 5: Does not reuse a bypassed pre-approval worker when
  //    workersInheritSkipPermissions is off
  // -------------------------------------------------------------------------

  it('refuses to reuse a bypassed pre-approval worker when workersInheritSkipPermissions is off', async () => {
    let step = 0;
    let observedLedger: Record<string, unknown> | null = null;

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      webhookOverrides: { skipPermissions: true },
      reviewLoopOverrides: { workersInheritSkipPermissions: false },
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && lastTool) {
          observedLedger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(observedLedger.worktreeCwd),
            agent: 'claude',
            prompt: 'Fresh supervised worker for PA-67.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        return textReply('Done.');
      },
    });

    // 1. Pre-approval delivery runs directly with webhook's `skipPermissions: true` -> creates a bypassed session.
    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-67', labels: ['ai-review', 'agent-ready'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d1.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );
    const preSessionId = readWebhookIssueSession(h.app.db, h.hookId, 'PA-67')!.session_id!;
    expect(h.app.context.sessions.find(preSessionId)?.skipPermissionsEnabled).toBe(true);

    // 2. Approved delivery engages review loop with `workersInheritSkipPermissions: false`:
    //    MUST NOT reuse the bypassed pre-approval session!
    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-67', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d2.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    expect(observedLedger?.workerSessionId).toBeNull();
    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-67')!;
    expect(loop.worker_session_id).not.toBe(preSessionId);
    expect(loop.workers_skip_permissions).toBe(0);
    expect(h.app.context.sessions.find(loop.worker_session_id!)?.skipPermissionsEnabled).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Q. Should-fix 6 + Nit 2: Durable max_rounds_reached from round/verdict AND
  //    git ref mutation (branch creation without HEAD/status change) caught
  // -------------------------------------------------------------------------

  it('derives max_rounds_reached durably at N = max with CHANGES_REQUESTED, and halts if reviewer mutates git refs', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review PA-68')) {
        return {
          mode: 'complete',
          // Every subagent prompt carries the PA-76 `## RESULT` trailer, so a
          // real reviewer writes its verdict ABOVE that section. The verdict
          // must still be judged from the whole answer (PA-213 regression).
          text:
            '**Verdict:** `CHANGES_REQUESTED`\n**Blocking findings:**\n1. Missing validation.\n\n' +
            '## RESULT\n- What changed: nothing, read-only review.\n- What was verified: read the diff.\n' +
            '- What could not be done or remains open: did not run tests.',
        };
      }
      if (prompt.includes('Review PA-69')) {
        return {
          mode: 'complete',
          text: '**Verdict:** `APPROVE`',
          // Mutate git refs (create a rogue branch) without modifying HEAD or working tree status!
          onPrompt: (cwd) => {
            execFileSync('git', ['branch', 'rogue-reviewer-branch'], { cwd });
          },
        };
      }
      return { mode: 'complete', text: 'Worker complete.' };
    };

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      reviewLoopOverrides: { maxRounds: 1 },
      llmHandler: (req) => {
        const lastTool = lastToolContent(req);
        // Loop 1 (PA-68): worker -> reviewer R1 returns CHANGES_REQUESTED -> orchestrator finishes cleanly without trying R2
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
            prompt: 'Implement PA-68.',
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
            prompt: 'Review PA-68.',
          });
        }
        if (step === 4) {
          step = 5;
          return textReply('Waiting on reviewer.');
        }
        if (step === 5) {
          step = 6;
          return textReply('Max rounds reached; listing open items.');
        }
        // Loop 2 (PA-69): worker -> reviewer creates rogue branch -> halted!
        if (step === 6) {
          step = 7;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 7 && lastTool) {
          ledger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 8;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-69.',
          });
        }
        if (step === 8) {
          step = 9;
          return textReply('Waiting on worker.');
        }
        if (step === 9) {
          step = 10;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledger?.worktreeCwd),
            agent: h.openaiProviderId!,
            prompt: 'Review PA-69.',
          });
        }
        return textReply('Waiting on reviewer.');
      },
    });

    // 1. PA-68: N = max (1/1) with CHANGES_REQUESTED -> state MUST be `max_rounds_reached` (even without attempting R2!)
    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-68', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d1.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );
    const loop68 = readReviewLoop(h.app.db, h.hookId, 'PA-68')!;
    expect(loop68.state).toBe('max_rounds_reached');
    expect(loop68.last_review_verdict).toBe('changes_requested');

    // 2. PA-69: reviewer creates a rogue git branch without touching HEAD or working tree -> halted!
    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-69', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d2.json().deliveryId as string)?.status === 'failed',
      10_000,
    );
    const loop69 = readReviewLoop(h.app.db, h.hookId, 'PA-69')!;
    expect(loop69.state).toBe('reviewer_modified_tree');
    expect(loop69.error).toMatch(/git refs changed/i);
    expect(loop69.error).toContain('refs/heads/rogue-reviewer-branch');
  });

  // -------------------------------------------------------------------------
  // S. Round 2 Blocker + Should-fix 1: Jira MCP issue_key scoping, protected-label
  //    addition refusal, transition extra-fields refusal, and edit_comment scoping
  // -------------------------------------------------------------------------

  it('scopes Jira MCP mutations to loop.issue_key, blocks adding protected labels, blocks transition fields, and restricts edit_comment to bot-authored comments', async () => {
    const toolResults: string[] = [];
    let step = 0;
    let regPrefix = '';

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'tool' && typeof last.content === 'string') {
          toolResults.push(last.content);
        }
        // 1. Cross-ticket comment on PA-999 -> MUST be refused
        if (step === 0) {
          step = 1;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_add_comment'),
            arguments: { issue_key: 'PA-999', body: 'cross-ticket hijack' },
          });
        }
        // 2. Cross-ticket label injection on PA-999 -> MUST be refused
        if (step === 1) {
          step = 2;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-999',
              fields: JSON.stringify({ labels: ['ai-review', 'agent-ready', 'approve'] }),
            },
          });
        }
        // 3. Cross-ticket transition on PA-999 -> MUST be refused
        if (step === 2) {
          step = 3;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_transition_issue'),
            arguments: { issue_key: 'PA-999', transition_id: 'In Review' },
          });
        }
        // 4. Adding `approve` label on PA-90 (approved by comment only, no `approve` label initially) -> MUST be refused
        if (step === 3) {
          step = 4;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-90',
              fields: JSON.stringify({ labels: ['ai-review', 'approve'] }),
            },
          });
        }
        // 5. Removing `agent-ready` on PA-90 -> ALLOWED
        if (step === 4) {
          step = 5;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-90',
              fields: JSON.stringify({ labels: ['ai-review'] }),
            },
          });
        }
        // 6. Re-adding `agent-ready` after removing it -> MUST be refused
        if (step === 5) {
          step = 6;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-90',
              fields: JSON.stringify({ labels: ['ai-review', 'agent-ready'] }),
            },
          });
        }
        // 7. Transition with extra `fields` (assignee) -> MUST be refused
        if (step === 6) {
          step = 7;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_transition_issue'),
            arguments: {
              issue_key: 'PA-90',
              transition_id: 'In Review',
              fields: JSON.stringify({ assignee: 'evil' }),
            },
          });
        }
        // 8. Editing a human's comment ID (`human-777`) -> MUST be refused
        if (step === 7) {
          step = 8;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_edit_comment'),
            arguments: {
              issue_key: 'PA-90',
              comment_id: 'human-777',
              body: 'rewrote human approval',
            },
          });
        }
        // 9. Posting bot's own comment on PA-90 -> ALLOWED (returns id: "bot-c-1")
        if (step === 8) {
          step = 9;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_add_comment'),
            arguments: { issue_key: 'PA-90', body: 'Initial summary' },
          });
        }
        // 10. Editing bot's own comment ("bot-c-1") -> ALLOWED
        if (step === 9) {
          step = 10;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_edit_comment'),
            arguments: { issue_key: 'PA-90', comment_id: 'bot-c-1', body: 'Updated summary' },
          });
        }
        // 11. Valid transition to In Review (no extra fields) -> ALLOWED
        if (step === 10) {
          step = 11;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_transition_issue'),
            arguments: { issue_key: 'PA-90', transition_id: 'In Review' },
          });
        }
        return textReply('All Jira MCP boundary checks complete.');
      },
    });
    regPrefix = h.mcpRegistryId!;

    // Approved via human comment `"go ahead"` (ticket has NO `approve` label).
    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-90',
        labels: ['ai-review', 'agent-ready'],
        commentBody: 'go ahead',
        actor: 'Stone Shi',
      }),
    );
    expect(d.statusCode).toBe(202);
    const deliveryId = d.json().deliveryId as string;
    await waitFor(
      () => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded',
      15_000,
    );

    // Refusals observed in tool results
    expect(toolResults.filter((r) => /only target "PA-90"/i.test(r))).toHaveLength(3);
    expect(toolResults.some((r) => /may not add protected label "approve"/i.test(r))).toBe(true);
    expect(toolResults.some((r) => /may never include protected label "agent-ready"/i.test(r))).toBe(true);
    expect(toolResults.some((r) => /jira_transition_issue parameter "fields" is not allowed/i.test(r))).toBe(true);
    expect(toolResults.some((r) => /not bot-authored/i.test(r))).toBe(true);

    // Only the 4 allowed calls reached the MCP server, all targeting PA-90
    expect(mcpServer?.calls.map((c) => c.tool)).toEqual([
      'jira_update_issue',
      'jira_add_comment',
      'jira_edit_comment',
      'jira_transition_issue',
    ]);
    expect(mcpServer?.calls.every((c) => c.args.issue_key === 'PA-90')).toBe(true);
    expect(mcpServer?.calls[2]?.args.comment_id).toBe('bot-c-1');
    expect(readWebhookDelivery(h.app.db, deliveryId)?.reason).toBeNull();
  });

  // -------------------------------------------------------------------------
  // T. Round 2 Should-fix 2 & 4: Human comment during live loop with maxConcurrent=1
  //    is NOT throttled, bypasses planner_prompt_queue (PA-122), arrives via
  //    planner_mailbox with all untrusted Jira fields sanitized & fenced
  // -------------------------------------------------------------------------

  it('forwards human comments during a live loop even with maxConcurrent=1 via planner_mailbox (never planner_prompt_queue) with all fields fenced & sanitized', async () => {
    let releaseWorker: (() => void) | null = null;
    sdkDecisionForPrompt = ({ record }) => {
      releaseWorker = () => record.release({ text: 'Worker finished.' });
      return { mode: 'hang' };
    };

    let ledger: Record<string, unknown> | null = null;
    let step = 0;
    const seenUserMessages: string[] = [];

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      webhookOverrides: { maxConcurrent: 1, overlapPolicy: 'skip' },
      llmHandler: (req) => {
        for (const m of req.messages) {
          if (m.role === 'user' && typeof m.content === 'string') {
            seenUserMessages.push(m.content);
          }
        }
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'tool' && typeof last.content === 'string') {
          try {
            const p = JSON.parse(last.content) as Record<string, unknown>;
            if (p.worktreeCwd) ledger = p;
          } catch {
            // ignore
          }
        }
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && ledger) {
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-91.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        return textReply('Acknowledged worker and forwarded human Jira update.');
      },
    });

    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-91', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d1.statusCode).toBe(202);
    expect(d1.json().status).toBe('running');
    const d1Id = d1.json().deliveryId as string;

    await waitFor(() => releaseWorker !== null, 5_000);
    const loopMid = readReviewLoop(h.app.db, h.hookId, 'PA-91')!;
    expect(loopMid.state).toBe('awaiting_worker');

    // Deliver a human comment while the loop is live and webhook maxConcurrent=1!
    const rawPayload = JSON.parse(
      jiraPayload({
        key: 'PA-91',
        labels: ['ai-review', 'agent-ready', 'approve', 'evil-label\u200b-tag'],
        commentBody: 'Please handle \u202e edge case\u0007 too!',
        actor: 'Stone\u200b Shi',
      }),
    ) as Record<string, unknown>;
    rawPayload.changelog = {
      items: [{ field: 'labels', fromString: 'a', toString: 'b' }],
    };

    const d2 = await deliver(h.app, h.slug, h.secret, JSON.stringify(rawPayload));
    expect(d2.statusCode).toBe(202);
    // MUST be skipped + forwarded, NEVER throttled by maxConcurrent: 1!
    expect(d2.json().status, d2.body).toBe('skipped');
    expect(d2.json().reason).toMatch(/forwarded human update/i);

    // PA-122 invariant: planner_prompt_queue MUST remain completely empty!
    expect(readPlannerQueuedPrompts(h.app.db, loopMid.orchestrator_chat_id)).toHaveLength(0);

    // Release the worker and let the loop settle cleanly.
    releaseWorker!();
    await waitFor(() => readWebhookDelivery(h.app.db, d1Id)?.status === 'succeeded', 10_000);

    const jiraMsg = seenUserMessages.find((m) => m.includes('Please handle'));
    expect(jiraMsg).toBeDefined();
    // All untrusted fields are inside nonce-delimited <<<JIRA ...>>> fences and sanitized.
    expect(jiraMsg).toMatch(/<<<JIRA actor [0-9a-f]{16}>>>/);
    expect(jiraMsg).toMatch(/<<<JIRA changedFields [0-9a-f]{16}>>>/);
    expect(jiraMsg).toMatch(/<<<JIRA labels [0-9a-f]{16}>>>/);
    expect(jiraMsg).toMatch(/<<<JIRA comment\.body [0-9a-f]{16}>>>/);
    // Zero-width / bidi / control chars stripped by sanitizeUntrustedText
    expect(jiraMsg).not.toContain('\u200b');
    expect(jiraMsg).not.toContain('\u202e');
    expect(jiraMsg).not.toContain('\u0007');
  });

  // -------------------------------------------------------------------------
  // U. Round 2 Should-fix 3: Concurrent qualifying deliveries race cleanly into
  //    exactly ONE orchestrator chat and forward the second delivery's comment
  // -------------------------------------------------------------------------

  it('serializes concurrent near-simultaneous qualifying deliveries with a synchronous claim, creating one chat and forwarding the second comment', async () => {
    const seenMessages: string[] = [];
    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      webhookOverrides: { maxConcurrent: 1, overlapPolicy: 'allow' },
      llmHandler: (req) => {
        for (const m of req.messages) {
          if (m.role === 'user' && typeof m.content === 'string') {
            seenMessages.push(m.content);
          }
        }
        return textReply('Done with PA-92.');
      },
    });

    const body1 = jiraPayload({
      key: 'PA-92',
      labels: ['ai-review', 'agent-ready', 'approve'],
      commentBody: 'First qualifying event',
    });
    const body2 = jiraPayload({
      key: 'PA-92',
      labels: ['ai-review', 'agent-ready', 'approve'],
      commentBody: 'Second concurrent comment MUST NOT be dropped',
    });

    const [r1, r2] = await Promise.all([
      deliver(h.app, h.slug, h.secret, body1),
      deliver(h.app, h.slug, h.secret, body2),
    ]);

    const statuses = [r1.json().status, r2.json().status].sort();
    expect(statuses).toEqual(['running', 'skipped']);

    const skippedRes = r1.json().status === 'skipped' ? r1.json() : r2.json();
    const runningRes = r1.json().status === 'running' ? r1.json() : r2.json();
    expect(skippedRes.reason).toMatch(/forwarded human update/i);

    await waitFor(
      () => readWebhookDelivery(h.app.db, runningRes.deliveryId as string)?.status === 'succeeded',
      10_000,
    );

    // Exactly ONE orchestrator chat was created (zero orphaned chats!).
    const chats = h.app.context.plannerChats.list(h.orchWorkspaceId);
    expect(chats).toHaveLength(1);
    // The second concurrent delivery's comment was buffered and flushed into the orchestrator mailbox!
    expect(
      seenMessages.some((m) => m.includes('Second concurrent comment MUST NOT be dropped')),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // V. Round 2 Still-partial 1 & 2: Bidirectional workers_skip_permissions update
  //    AND finish-check warning when Jira MCP is enabled but handoff is skipped
  // -------------------------------------------------------------------------

  it('updates workers_skip_permissions to 0 when a supervised worker is reused, and warns on finish if Jira MCP handoff is incomplete', async () => {
    sdkDecisionForPrompt = () => ({ mode: 'complete', text: 'Plan or work done.' });

    let ledger: Record<string, unknown> | null = null;
    let step = 0;

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      // Webhook has skipPermissions=true, workersInheritSkipPermissions=false initially for triage,
      // then we flip workersInheritSkipPermissions=true before approval!
      webhookOverrides: { skipPermissions: true },
      reviewLoopOverrides: { workersInheritSkipPermissions: false },
      llmHandler: (req) => {
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'tool' && typeof last.content === 'string') {
          try {
            const p = JSON.parse(last.content) as Record<string, unknown>;
            if (p.worktreeCwd) ledger = p;
          } catch {
            // ignore
          }
        }
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && ledger?.workerSessionId) {
          step = 2;
          return toolCallReply('send_instruction', {
            sessionId: String(ledger.workerSessionId),
            prompt: 'Execute the plan on PA-93.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        // Deliberately finish WITHOUT calling jira_transition_issue or jira_update_issue!
        return textReply('Finished without calling Jira MCP.');
      },
    });

    // 1. Pre-approval run creates a supervised coding worker (`skipPermissions: false` by changing webhook first).
    await patch(h.app, `/api/webhooks/${h.hookId}`, { skipPermissions: false });
    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-93', labels: ['ai-review', 'agent-ready'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d1.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );
    const cachedWorker = readWebhookIssueSession(h.app.db, h.hookId, 'PA-93')!;
    expect(h.app.context.sessions.find(cachedWorker.session_id!)?.skipPermissionsEnabled).toBe(false);

    // 2. Enable skipPermissions + workersInheritSkipPermissions=true on webhook, then approve PA-93.
    const patchRes = await patch(h.app, `/api/webhooks/${h.hookId}`, {
      skipPermissions: true,
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
        projectMap: [{ projectKey: 'PA', cwd: h.app.projectDir }],
        reviewLoop: {
          enabled: true,
          orchestratorAgent: h.orchAgentId,
          orchestratorModel: 'gpt-4o-mini',
          reviewers: [{ agent: h.openaiProviderId! }],
          maxRounds: 2,
          workersInheritSkipPermissions: true,
          jiraMcpRegistryId: h.mcpRegistryId!,
        },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);

    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-93', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d2.statusCode).toBe(202);
    expect(d2.json().status, d2.body).toBe('running');
    const d2Id = d2.json().deliveryId as string;
    await waitFor(() => {
      const row = readWebhookDelivery(h.app.db, d2Id);
      if (row?.status === 'failed') throw new Error(`d2 failed: ${row.error ?? row.reason}`);
      return row?.status === 'succeeded';
    }, 10_000);

    // Bidirectional ledger check: even though webhook had workersInheritSkipPermissions=true,
    // reusing the supervised worker updated `workers_skip_permissions` down to 0!
    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-93')!;
    expect(loop.workers_skip_permissions).toBe(0);
    expect(loop.state).toBe('completed');

    // Finish-check warning: Jira MCP was enabled, neither transition nor label removal ran!
    const delivery = readWebhookDelivery(h.app.db, d2Id)!;
    expect(delivery.reason).toMatch(/without completing Jira handoff/i);
    expect(delivery.reason).toMatch(/In Review/i);
    expect(delivery.reason).toMatch(/agent-ready/i);

    const historyRes = await get(h.app, `/api/planner/chats/${loop.orchestrator_chat_id}/history`);
    expect(historyRes.statusCode).toBe(200);
    const events = historyRes.json().events as Array<{ kind: string; level?: string; text?: string }>;
    expect(
      events.some(
        (e) =>
          e.kind === 'notice' &&
          e.level === 'warn' &&
          typeof e.text === 'string' &&
          /without completing Jira handoff/i.test(e.text),
      ),
    ).toBe(true);
  });

  it('removes agent-ready itself when the orchestrator finishes without doing it, keeping the other labels', async () => {
    sdkDecisionForPrompt = () => ({ mode: 'complete', text: 'Plan or work done.' });

    let ledger: Record<string, unknown> | null = null;
    let step = 0;

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      // Webhook has skipPermissions=true, workersInheritSkipPermissions=false initially for triage,
      // then we flip workersInheritSkipPermissions=true before approval!
      webhookOverrides: { skipPermissions: true },
      reviewLoopOverrides: { workersInheritSkipPermissions: false },
      llmHandler: (req) => {
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'tool' && typeof last.content === 'string') {
          try {
            const p = JSON.parse(last.content) as Record<string, unknown>;
            if (p.worktreeCwd) ledger = p;
          } catch {
            // ignore
          }
        }
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && ledger?.workerSessionId) {
          step = 2;
          return toolCallReply('send_instruction', {
            sessionId: String(ledger.workerSessionId),
            prompt: 'Execute the plan on PA-93.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        // Deliberately finish WITHOUT calling jira_transition_issue or jira_update_issue!
        return textReply('Finished without calling Jira MCP.');
      },
    });

    // 1. Pre-approval run creates a supervised coding worker (`skipPermissions: false` by changing webhook first).
    await patch(h.app, `/api/webhooks/${h.hookId}`, { skipPermissions: false });
    mcpServer!.issue.labels = ['ai-review', 'agent-ready', 'approve'];
    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-93', labels: ['ai-review', 'agent-ready'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d1.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );
    const cachedWorker = readWebhookIssueSession(h.app.db, h.hookId, 'PA-93')!;
    expect(h.app.context.sessions.find(cachedWorker.session_id!)?.skipPermissionsEnabled).toBe(false);

    // 2. Enable skipPermissions + workersInheritSkipPermissions=true on webhook, then approve PA-93.
    const patchRes = await patch(h.app, `/api/webhooks/${h.hookId}`, {
      skipPermissions: true,
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
        projectMap: [{ projectKey: 'PA', cwd: h.app.projectDir }],
        reviewLoop: {
          enabled: true,
          orchestratorAgent: h.orchAgentId,
          orchestratorModel: 'gpt-4o-mini',
          reviewers: [{ agent: h.openaiProviderId! }],
          maxRounds: 2,
          workersInheritSkipPermissions: true,
          jiraMcpRegistryId: h.mcpRegistryId!,
        },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);

    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-93', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d2.statusCode).toBe(202);
    expect(d2.json().status, d2.body).toBe('running');
    const d2Id = d2.json().deliveryId as string;
    await waitFor(() => {
      const row = readWebhookDelivery(h.app.db, d2Id);
      if (row?.status === 'failed') throw new Error(`d2 failed: ${row.error ?? row.reason}`);
      return row?.status === 'succeeded';
    }, 10_000);

    // Bidirectional ledger check: even though webhook had workersInheritSkipPermissions=true,
    // reusing the supervised worker updated `workers_skip_permissions` down to 0!
    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-93')!;
    expect(loop.workers_skip_permissions).toBe(0);
    expect(loop.state).toBe('completed');

    // The server removed agent-ready (and only it) after the orchestrator skipped it.
    const updates = mcpServer!.calls.filter((c) => c.tool === 'jira_update_issue');
    expect(updates).toHaveLength(1);
    expect(updates[0]!.args.issue_key).toBe('PA-93');
    expect(JSON.parse(String(updates[0]!.args.fields))).toEqual({ labels: ['ai-review', 'approve'] });
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-93')!.jira_removed_agent_ready).toBe(1);

    // The label is gone, so the delivery no longer carries the "agent-ready was not removed" warning.
    const delivery = readWebhookDelivery(h.app.db, d2Id)!;
    expect(delivery.reason ?? '').not.toMatch(/agent-ready/i);
    expect(delivery.reason ?? '').toMatch(/In Review/i);

    const historyRes = await get(h.app, `/api/planner/chats/${loop.orchestrator_chat_id}/history`);
    const events = historyRes.json().events as Array<{ kind: string; level?: string; text?: string }>;
    expect(
      events.some(
        (e) => e.kind === 'notice' && typeof e.text === 'string' && /server removed the agent-ready label/i.test(e.text),
      ),
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // W. Round 2 Nit: Boot reconcile releases stranded awaiting_reviewer loop
  //    whose watch row is missing so awaitingReviewerTreeRoots() never wedges
  // -------------------------------------------------------------------------

  it('reconciles a loop stranded in awaiting_reviewer with no watch row at boot and releases its tree root', async () => {
    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      llmHandler: () => textReply('noop'),
    });

    const chat = h.app.context.plannerChats.create({
      workspaceId: h.orchWorkspaceId,
      title: 'Stranded Reviewer Loop',
    });
    const now = Date.now();
    upsertReviewLoop(h.app.db, {
      id: crypto.randomUUID(),
      webhook_id: h.hookId,
      issue_key: 'PA-94',
      orchestrator_chat_id: chat.id,
      worktree_cwd: h.app.projectDir,
      worker_session_id: 'worker-done',
      worker_agent_session_id: null,
      worker_agent: 'claude',
      worker_model: null,
      reviewer_session_id: 'ghost-reviewer-missing-watch',
      reviewer_agent: h.openaiProviderId!,
      reviewer_model: null,
      round: 1,
      max_rounds: 3,
      actions_used: 2,
      max_actions: 8,
      state: 'awaiting_reviewer',
      last_reviewer_family: 'openai',
      last_review_verdict: null,
      max_rounds_hit: 0,
      workers_skip_permissions: 0,
      reviewer_baseline_head: 'abc123',
      reviewer_baseline_status: '',
      reviewer_baseline_refs: 'refs/heads/main abc123',
      current_labels_json: JSON.stringify(['ai-review', 'agent-ready', 'approve']),
      bot_comment_ids_json: JSON.stringify([]),
      jira_transitioned_in_review: 0,
      jira_removed_agent_ready: 0,
      delivery_id: null,
      error: null,
      created_at: now,
      updated_at: now,
      finished_at: null,
    });

    // Before boot reconcile, the stranded awaiting_reviewer loop holds the tree root.
    expect(h.app.context.reviewLoops.awaitingReviewerTreeRoots()).toHaveLength(1);

    let released = false;
    h.app.context.reviewLoops.setReviewerTreeReleasedHandler(() => {
      released = true;
    });
    h.app.context.reviewLoops.reconcileOrphanedLoopsAfterBoot();

    expect(released).toBe(true);
    expect(h.app.context.reviewLoops.awaitingReviewerTreeRoots()).toHaveLength(0);
    const reconciled = readReviewLoop(h.app.db, h.hookId, 'PA-94')!;
    expect(reconciled.state).toBe('failed');
    expect(reconciled.error).toMatch(/orphaned across restart/i);
  });

  // -------------------------------------------------------------------------
  // X. Round 3 Should-fix 1: Human removing agent-ready/approve on a webhook
  //    with `filter.labels: ['agent-ready']` refreshes stored labels & forwards
  //    before filter runs, and `agent-ready` is unconditionally refused on update
  // -------------------------------------------------------------------------

  it('refreshes stored labels and forwards when a human removes agent-ready/approve despite a labels filter, and unconditionally refuses setting agent-ready', async () => {
    let releaseWorker: (() => void) | null = null;
    sdkDecisionForPrompt = ({ record }) => {
      releaseWorker = () => record.release({ text: 'Worker done.' });
      return { mode: 'hang' };
    };

    const toolResults: string[] = [];
    const seenUserMessages: string[] = [];
    let ledger: Record<string, unknown> | null = null;
    let step = 0;
    let regPrefix = '';

    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      llmHandler: (req) => {
        for (const m of req.messages) {
          if (m.role === 'user' && typeof m.content === 'string') {
            seenUserMessages.push(m.content);
          }
        }
        const last = req.messages[req.messages.length - 1];
        if (last?.role === 'tool' && typeof last.content === 'string') {
          toolResults.push(last.content);
          try {
            const p = JSON.parse(last.content) as Record<string, unknown>;
            if (p.worktreeCwd) ledger = p;
          } catch {
            // ignore
          }
        }
        if (step === 0) {
          step = 1;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 1 && ledger) {
          step = 2;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'worker',
            path: String(ledger.worktreeCwd),
            agent: 'claude',
            prompt: 'Implement PA-95.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        // After waking with the human label-removal event, attempt to re-add `agent-ready`
        // AND attempt to re-add `approve` (which the human just removed!) -> BOTH refused!
        if (step === 3) {
          step = 4;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-95',
              fields: JSON.stringify({ labels: ['ai-review', 'agent-ready'] }),
            },
          });
        }
        if (step === 4) {
          step = 5;
          return toolCallReply(CALL_MCP_TOOL_NAME, {
            tool: mcpQualifiedToolName(regPrefix, 'jira_update_issue'),
            arguments: {
              issue_key: 'PA-95',
              fields: JSON.stringify({ labels: ['ai-review', 'approve'] }),
            },
          });
        }
        return textReply('Stopped cleanly after human removed labels.');
      },
    });
    regPrefix = h.mcpRegistryId!;

    // Add `labels: ['agent-ready']` to the webhook filter (the standard Jira webhook setup).
    const patchRes = await patch(h.app, `/api/webhooks/${h.hookId}`, {
      config: {
        type: 'jira',
        filter: { labels: ['agent-ready'], excludeActors: ['Bamboozen'] },
        projectMap: [{ projectKey: 'PA', cwd: h.app.projectDir }],
        reviewLoop: {
          enabled: true,
          triggerLabel: 'ai-review',
          orchestratorAgent: h.orchAgentId,
          orchestratorModel: 'gpt-4o-mini',
          reviewers: [{ agent: h.openaiProviderId!, model: 'gpt-5.4' }],
          maxRounds: 2,
          workersInheritSkipPermissions: false,
          jiraMcpRegistryId: regPrefix,
        },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);

    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-95', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d1.statusCode).toBe(202);
    expect(d1.json().status, d1.body).toBe('running');
    const d1Id = d1.json().deliveryId as string;

    await waitFor(() => releaseWorker !== null, 5_000);

    // 1. Bot echo event while live MUST still be filtered (PA-197 preserved).
    const echoRes = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-95', labels: ['ai-review'], actor: 'Bamboozen' }),
    );
    expect(echoRes.json().status).toBe('filtered');

    // 2. Human removes `agent-ready` AND `approve` to stop the loop!
    // Even though `filter.labels` requires `agent-ready`, the live loop MUST
    // refresh `current_labels_json` and forward this human event to `planner_mailbox`.
    const humanRemove = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({
        key: 'PA-95',
        labels: ['ai-review'],
        actor: 'Stone Shi',
        commentBody: 'Stopping this loop for now.',
      }),
    );
    expect(humanRemove.json().status, humanRemove.body).toBe('skipped');
    expect(humanRemove.json().reason).toMatch(/forwarded human update/i);

    const loopMid = readReviewLoop(h.app.db, h.hookId, 'PA-95')!;
    expect(JSON.parse(loopMid.current_labels_json!)).toEqual(['ai-review']);

    releaseWorker!();
    await waitFor(() => readWebhookDelivery(h.app.db, d1Id)?.status === 'succeeded', 10_000);

    expect(toolResults.some((r) => /may never include protected label "agent-ready"/i.test(r))).toBe(true);
    expect(toolResults.some((r) => /may not add protected label "approve"/i.test(r))).toBe(true);
    // The server's own end-of-loop label read may appear; nothing may have been written.
    expect(mcpServer?.calls.filter((c) => c.tool !== 'jira_get_issue')).toHaveLength(0);
    expect(seenUserMessages.some((m) => m.includes('Stopping this loop for now.'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Y. Round 3 Nits: strict schema allowlist, dual label source refusal,
  //    terminal-state Jira MCP refusal, strict comment-id & status parsing,
  //    and live pendingApproval visibility in get_review_loop
  // -------------------------------------------------------------------------

  it('enforces Round 3 nit guards (dual label sources, non-schema keys, terminal-state MCP refusal, strict comment-id/status extraction, and pendingApproval)', async () => {
    // 1. Dual label sources refused in `parseLabelsFromUpdateArgs`
    const dual = parseLabelsFromUpdateArgs({
      fields: JSON.stringify({ labels: ['ai-review'] }),
      labels: ['ai-review', 'approve'],
    });
    expect(dual.valid).toBe(false);
    expect(dual.error).toMatch(/both "fields\.labels" and top-level "labels"/i);

    // 2. Comment-id extraction ignores nested `author.id` when top-level id is absent
    expect(
      extractCreatedCommentId(JSON.stringify({ author: { id: 'user-999' }, body: 'hi' })),
    ).toBeNull();
    expect(
      extractCreatedCommentId(JSON.stringify({ id: 'bot-42', author: { id: 'user-999' } })),
    ).toBe('bot-42');

    // 3. Status extraction reads structured status field, never arbitrary description text
    expect(
      extractStatusNameFromMcpResult(
        JSON.stringify({
          issue: {
            fields: {
              description: 'Please move to In Review once done.',
              status: { name: 'In Progress' },
            },
          },
        }),
      ),
    ).toBe('In Progress');
    expect(
      extractStatusNameFromMcpResult(
        JSON.stringify({
          issue: { fields: { status: { name: 'In Review' } } },
        }),
      ),
    ).toBe('In Review');

    // 4. Direct ReviewLoopService checkMcpToolCall: non-schema keys + terminal-state refusal + pendingApproval view
    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      llmHandler: () => textReply('noop'),
    });
    const chat = h.app.context.plannerChats.create({
      workspaceId: h.orchWorkspaceId,
      title: 'Nit Guard Loop',
    });
    const now = Date.now();
    const baseRow = {
      id: crypto.randomUUID(),
      webhook_id: h.hookId,
      issue_key: 'PA-96',
      orchestrator_chat_id: chat.id,
      worktree_cwd: h.app.projectDir,
      worker_session_id: null,
      worker_agent_session_id: null,
      worker_agent: 'claude',
      worker_model: null,
      reviewer_session_id: null,
      reviewer_agent: null,
      reviewer_model: null,
      round: 0,
      max_rounds: 3,
      actions_used: 0,
      max_actions: 8,
      state: 'running' as const,
      last_reviewer_family: null,
      last_review_verdict: null,
      max_rounds_hit: 0,
      workers_skip_permissions: 0,
      reviewer_baseline_head: null,
      reviewer_baseline_status: null,
      reviewer_baseline_refs: null,
      current_labels_json: JSON.stringify(['ai-review', 'agent-ready', 'approve']),
      bot_comment_ids_json: JSON.stringify([]),
      jira_transitioned_in_review: 0,
      jira_removed_agent_ready: 0,
      delivery_id: null,
      error: null,
      created_at: now,
      updated_at: now,
      finished_at: null,
    };
    upsertReviewLoop(h.app.db, baseRow);

    const check = (toolName: string, args: Record<string, unknown>) =>
      h.app.context.reviewLoops.checkMcpToolCall(chat.id, {
        isReadOnlyMcp: false,
        resolved: { registryId: h.mcpRegistryId!, registryName: 'Jira', tool: { name: toolName } },
        toolArgs: { arguments: args },
        enabledTools: [],
        resolveToolName: () => null,
      });

    // Non-schema keys refused
    expect(check('jira_add_comment', { issue_key: 'PA-96', body: 'hi', public: true })).toMatchObject({
      allowed: false,
    });
    expect(check('jira_transition_issue', { issue_key: 'PA-96', status: 'In Review' })).toMatchObject({
      allowed: false,
    });
    expect(check('jira_update_issue', { issue_key: 'PA-96', labels: ['ai-review'] })).toMatchObject({
      allowed: false,
    });
    // Even while `current_labels_json` still contains `agent-ready`, setting `agent-ready` is refused!
    expect(
      check('jira_update_issue', {
        issue_key: 'PA-96',
        fields: JSON.stringify({ labels: ['ai-review', 'agent-ready'] }),
      }),
    ).toMatchObject({ allowed: false });

    // Ledger includes live pendingApproval flags
    const ledgerView = h.app.context.reviewLoops.getLedgerForChat(chat.id)!;
    expect(ledgerView.pendingApproval).toBe(false);
    expect(ledgerView.workerPendingApproval).toBe(false);
    expect(ledgerView.reviewerPendingApproval).toBe(false);

    // Terminal state refuses ALL mutating Jira MCP calls
    upsertReviewLoop(h.app.db, { ...baseRow, state: 'completed', finished_at: now });
    const termRes = check('jira_add_comment', { issue_key: 'PA-96', body: 'post-finish comment' });
    expect(termRes.allowed).toBe(false);
    if (!termRes.allowed) {
      expect(termRes.message).toMatch(/already finished/i);
    }
  });

  // -------------------------------------------------------------------------
  // Y. Host-wide globalSkipPermissions with workersInheritSkipPermissions: false
  // -------------------------------------------------------------------------

  it('allows rework send_instruction on its own worker when globalSkipPermissions is on and workersInheritSkipPermissions is off, and fails closed if global is turned off mid-loop', async () => {
    let step = 0;
    let reviewRound = 0;
    let ledger: Record<string, unknown> | null = null;
    let ledgerAfterWorker: Record<string, unknown> | null = null;
    let sendInstructionResult = '';

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review PA-301')) {
        reviewRound += 1;
        if (reviewRound === 1) {
          return {
            mode: 'complete',
            text: '**Verdict:** `CHANGES_REQUESTED`\n**Blocking findings:**\n1. Fix edge case.',
          };
        }
        return { mode: 'complete', text: '**Verdict:** `APPROVE`' };
      }
      return { mode: 'complete', text: 'Worker completed changes.' };
    };

    const h = await setupHarness({
      createOpenAiCustomProvider: true,
      webhookOverrides: { skipPermissions: true },
      reviewLoopOverrides: {
        workersInheritSkipPermissions: false,
        maxRounds: 3,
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
            prompt: 'Implement PA-301.',
          });
        }
        if (step === 2) {
          step = 3;
          return textReply('Waiting on worker.');
        }
        if (step === 3) {
          step = 4;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 4 && lastTool) {
          ledgerAfterWorker = JSON.parse(lastTool) as Record<string, unknown>;
          step = 5;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledgerAfterWorker.worktreeCwd),
            agent: h.openaiProviderId!,
            prompt: 'Review PA-301 round 1.',
          });
        }
        if (step === 5) {
          step = 6;
          return textReply('Waiting on reviewer round 1.');
        }
        if (step === 6) {
          step = 7;
          return toolCallReply('send_instruction', {
            sessionId: String(ledgerAfterWorker?.workerSessionId),
            prompt: 'Address blocking finding 1 on PA-301.',
          });
        }
        if (step === 7 && lastTool) {
          sendInstructionResult = lastTool;
          step = 8;
          return textReply('Waiting on worker rework.');
        }
        if (step === 8) {
          step = 9;
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(ledgerAfterWorker?.worktreeCwd),
            agent: h.openaiProviderId!,
            prompt: 'Review PA-301 round 2.',
          });
        }
        if (step === 9) {
          step = 10;
          return textReply('Waiting on reviewer round 2.');
        }
        return textReply('Approved after round 2.');
      },
    });

    // Enable host-wide globalSkipPermissions while the webhook has workersInheritSkipPermissions: false.
    await h.app.context.sessions.setGlobalSkipPermissions(true);

    // 1. Pre-approval delivery runs with webhook `skipPermissions: true` -> creates an
    //    explicitly bypassed session (`explicit_skip_permissions = 1`). Even under
    //    globalSkipPermissions, the loop must STILL refuse to reuse it when
    //    `workersInheritSkipPermissions` is false.
    const d1 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-301', labels: ['ai-review', 'agent-ready'] }),
    );
    await waitFor(
      () => readWebhookDelivery(h.app.db, d1.json().deliveryId as string)?.status === 'succeeded',
      10_000,
    );
    const preSessionId = readWebhookIssueSession(h.app.db, h.hookId, 'PA-301')!.session_id!;
    expect(h.app.context.sessions.hasPerSessionSkipPermissions(preSessionId)).toBe(true);

    // 2. Approved delivery engages the review loop: it must spawn a fresh worker
    //    (not reuse `preSessionId`), keep `workers_skip_permissions === 0` in the ledger
    //    despite `skipPermissionsEnabled === true` from the global switch, and allow
    //    `send_instruction` for round-1 rework!
    const d2 = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-301', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d2.statusCode).toBe(202);
    const d2Id = d2.json().deliveryId as string;
    await waitFor(() => {
      const row = readWebhookDelivery(h.app.db, d2Id);
      if (row?.status === 'failed') throw new Error(`d2 failed: ${row.error ?? row.reason}`);
      return row?.status === 'succeeded';
    }, 15_000);

    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-301')!;
    expect(loop.worker_session_id).toBeTruthy();
    expect(loop.worker_session_id).not.toBe(preSessionId);
    expect(loop.workers_skip_permissions).toBe(0);
    expect(ledgerAfterWorker?.workersSkipPermissions).toBe(false);
    expect(h.app.context.sessions.find(loop.worker_session_id!)?.skipPermissionsEnabled).toBe(true);
    expect(h.app.context.sessions.hasPerSessionSkipPermissions(loop.worker_session_id!)).toBe(false);
    expect(sendInstructionResult).not.toMatch(/Refusing.*workersInheritSkipPermissions/i);
    expect(loop.round).toBe(2);
    expect(loop.state).toBe('completed');

    // 3. Fail-closed check: if the operator turns globalSkipPermissions OFF while that
    //    live worker (born with `spec.skipPermissions: true`) is still running,
    //    `hasPerSessionSkipPermissions` flips to true and `beforeSendInstruction` refuses.
    await h.app.context.sessions.setGlobalSkipPermissions(false);
    expect(h.app.context.sessions.hasPerSessionSkipPermissions(loop.worker_session_id!)).toBe(true);
    upsertReviewLoop(h.app.db, {
      ...loop,
      state: 'running',
      finished_at: null,
      actions_used: 0,
    });
    const blockedCheck = h.app.context.reviewLoops.beforeSendInstruction(
      loop.orchestrator_chat_id,
      loop.worker_session_id!,
    );
    expect(blockedCheck).toMatchObject({ ok: false });
    if (blockedCheck && !blockedCheck.ok) {
      expect(blockedCheck.error).toMatch(/workersInheritSkipPermissions is off/i);
    }
  });

  // -------------------------------------------------------------------------
  // Z. Reviewer quota exhaustion & rate-limit fallback + round refund
  // -------------------------------------------------------------------------

  it('classifies rate-limit/error reviewer outcomes accurately and skips quota-exhausted reviewers', () => {
    // Rate-limit / quota CLI text with no verdict
    expect(
      isQuotaOrRateLimitFailureText("You've hit your 5-hour limit · resets 5:10pm (America/Los_Angeles)"),
    ).toBe(true);
    expect(isQuotaOrRateLimitFailureText('Rate limit exceeded. Try again later.')).toBe(true);
    expect(isQuotaOrRateLimitFailureText('Credit balance is too low to access the API.')).toBe(true);

    // Long real review (>600 chars) mentioning rate limits without a verdict must NOT be misclassified
    const longReview = `Reviewed the diff thoroughly. The rate limit exceeded branch looks solid. ${'Details about implementation correctness. '.repeat(20)}`;
    expect(longReview.length).toBeGreaterThan(600);
    expect(isQuotaOrRateLimitFailureText(longReview)).toBe(false);

    // Explicit verdict always wins even if text mentions rate limit
    expect(
      isFailedReviewerOutcome({
        verdict: 'approved',
        status: 'idle',
        isError: false,
        rateLimited: true,
        text: "**Verdict:** `APPROVE`\nRate limit exceeded handling looks good.",
      }),
    ).toBe(false);

    // Structured rateLimit signal or isError with no verdict -> failed
    expect(
      isFailedReviewerOutcome({
        verdict: null,
        status: 'idle',
        isError: false,
        rateLimited: true,
        text: 'Unable to continue.',
      }),
    ).toBe(true);
    expect(
      isFailedReviewerOutcome({
        verdict: null,
        status: 'idle',
        isError: true,
        text: 'Unexpected error',
      }),
    ).toBe(true);

    // Quota-exhausted UsageService.peek() skips claude (100%) and picks codex (8%)
    const fakeUsage = new UsageService([
      {
        get: async () => ({
          agent: 'claude',
          agentDisplayName: 'Claude',
          available: true,
          percentUsed: 100,
          windowLabel: '5-hour',
          resetsAtLabel: 'Dec 13, 5:10pm',
          timezone: 'America/Los_Angeles',
          windows: [{ label: '5-hour', percentUsed: 100, resetsAtLabel: 'Dec 13, 5:10pm', timezone: 'America/Los_Angeles' }],
          updatedAt: '2026-12-14T00:33:15.933Z',
          error: null,
        }),
        peek: () => ({
          agent: 'claude',
          agentDisplayName: 'Claude',
          available: true,
          percentUsed: 100,
          windowLabel: '5-hour',
          resetsAtLabel: 'Dec 13, 5:10pm',
          timezone: 'America/Los_Angeles',
          windows: [{ label: '5-hour', percentUsed: 100, resetsAtLabel: 'Dec 13, 5:10pm', timezone: 'America/Los_Angeles' }],
          updatedAt: '2026-12-14T00:33:15.933Z',
          error: null,
        }),
        stop: () => {},
      },
      {
        get: async () => ({
          agent: 'codex',
          agentDisplayName: 'Codex',
          available: true,
          percentUsed: 8,
          windowLabel: '5-hour',
          resetsAtLabel: 'Dec 13, 9:23pm',
          timezone: 'America/Los_Angeles',
          windows: [{ label: '5-hour', percentUsed: 8, resetsAtLabel: 'Dec 13, 9:23pm', timezone: 'America/Los_Angeles' }],
          updatedAt: '2026-12-14T00:33:06.777Z',
          error: null,
        }),
        peek: () => ({
          agent: 'codex',
          agentDisplayName: 'Codex',
          available: true,
          percentUsed: 8,
          windowLabel: '5-hour',
          resetsAtLabel: 'Dec 13, 9:23pm',
          timezone: 'America/Los_Angeles',
          windows: [{ label: '5-hour', percentUsed: 8, resetsAtLabel: 'Dec 13, 9:23pm', timezone: 'America/Los_Angeles' }],
          updatedAt: '2026-12-14T00:33:06.777Z',
          error: null,
        }),
        stop: () => {},
      },
    ]);
    const fakeAgents = {
      get: () => ({ transports: ['structured'], isAvailable: () => true }),
    } as never;
    const filtered = filterEligibleReviewers(
      [
        { agent: 'claude', model: 'opus', effectiveModel: 'opus', family: 'anthropic' },
        { agent: 'codex', model: 'gpt-6.2-sol', effectiveModel: 'gpt-6.2-sol', family: 'openai' },
        { agent: 'agy', model: 'gemini-4-neon-xhigh', effectiveModel: 'gemini-4-neon-xhigh', family: 'google' },
      ],
      { agents: fakeAgents, usage: fakeUsage },
    );
    expect(filtered.allExhaustedOrFailed).toBe(false);
    expect(filtered.eligible.map((c) => c.agent)).toEqual(['codex', 'agy']);
    expect(filtered.skipped).toEqual([{ agent: 'claude', reason: 'quota_exhausted' }]);
    const chosen = selectReviewLoopReviewer(
      { agent: 'agy', model: 'gemini-4-neon-high', effectiveModel: 'gemini-4-neon-high' },
      filtered.eligible,
    );
    expect(chosen?.agent).toBe('codex');
    expect(chosen?.sameFamily).toBe(false);
  });

  it('refunds round and falls back to the next configured reviewer when the primary reviewer hits a 5-hour limit', async () => {
    let step = 0;
    let ledger: Record<string, unknown> | null = null;
    let fallbackLedger: Record<string, unknown> | null = null;
    let firstReviewerMailbox = '';
    let providerAId = '';
    let providerBId = '';

    sdkDecisionForPrompt = ({ prompt }) => {
      if (prompt.includes('Review PA-302 attempt 1')) {
        return {
          mode: 'complete',
          text: "You've hit your 5-hour limit · resets 5:10pm (America/Los_Angeles)",
        };
      }
      if (prompt.includes('Review PA-302 attempt 2')) {
        return {
          mode: 'complete',
          text: '**Verdict:** `APPROVE`\nEverything looks solid.',
        };
      }
      return { mode: 'complete', text: 'Implemented PA-302.' };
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
            prompt: 'Implement PA-302.',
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
            agent: providerAId,
            prompt: 'Review PA-302 attempt 1.',
          });
        }
        if (step === 4) {
          step = 5;
          return textReply('Waiting on primary reviewer.');
        }
        if (step === 5) {
          const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
          firstReviewerMailbox = typeof lastUser?.content === 'string' ? lastUser.content : '';
          step = 6;
          return toolCallReply('get_review_loop', {});
        }
        if (step === 6 && lastTool) {
          fallbackLedger = JSON.parse(lastTool) as Record<string, unknown>;
          step = 7;
          const nextRev = fallbackLedger.selectedReviewer as { agent: string; model?: string | null };
          return toolCallReply('start_subagent_session', {
            kind: 'coding_agent',
            role: 'reviewer',
            path: String(fallbackLedger.worktreeCwd),
            agent: nextRev.agent,
            ...(nextRev.model ? { model: nextRev.model } : {}),
            prompt: 'Review PA-302 attempt 2.',
          });
        }
        if (step === 7) {
          step = 8;
          return textReply('Waiting on fallback reviewer.');
        }
        return textReply('Approved via fallback reviewer.');
      },
    });
    providerAId = h.openaiProviderId!;

    // Add a second cross-family custom provider (`google` family) as backup reviewer #2.
    const provBRes = await post(h.app, '/api/custom-claude-providers', {
      name: 'Gemini Backup Router',
      providerKind: 'claude-compatible',
      baseUrl: 'https://gemini-router.example.com/anthropic',
      apiKey: 'sk-test-backup-key',
      models: ['gemini-4-neon-high'],
      defaultModel: 'gemini-4-neon-high',
      allowUnattended: true,
    });
    expect(provBRes.statusCode, provBRes.body).toBe(201);
    providerBId = provBRes.json().id as string;

    // Configure reviewers in priority order: [providerA (openai), providerB (google)]
    const patchRes = await patch(h.app, `/api/webhooks/${h.hookId}`, {
      config: {
        type: 'jira',
        filter: { excludeActors: ['Bamboozen'] },
        projectMap: [{ projectKey: 'PA', cwd: h.app.projectDir }],
        reviewLoop: {
          enabled: true,
          triggerLabel: 'ai-review',
          orchestratorAgent: h.orchAgentId,
          orchestratorModel: 'gpt-4o-mini',
          reviewers: [
            { agent: providerAId, model: 'gpt-5.4' },
            { agent: providerBId, model: 'gemini-4-neon-high' },
          ],
          maxRounds: 2,
          workersInheritSkipPermissions: true,
        },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-302', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    expect(d.statusCode).toBe(202);
    const deliveryId = d.json().deliveryId as string;
    await waitFor(() => {
      const row = readWebhookDelivery(h.app.db, deliveryId);
      if (row?.status === 'failed') throw new Error(`delivery failed: ${row.error ?? row.reason}`);
      return row?.status === 'succeeded';
    }, 15_000);

    // 1. Primary reviewer's 5-hour limit was detected, round refunded, and fallback announced.
    expect(firstReviewerMailbox).toMatch(/not counted against maxRounds \(round 0\/2\)/i);
    expect(firstReviewerMailbox).toContain(providerBId);

    // 2. `get_review_loop()` after the failure automatically switched `selectedReviewer` to providerB
    //    and kept `round` at 0.
    expect(fallbackLedger?.round).toBe(0);
    expect((fallbackLedger?.selectedReviewer as { agent: string } | null)?.agent).toBe(providerBId);

    // 3. Final loop state: completed after ONLY 1 counted review round (not 2!), with providerA recorded failed.
    const loop = readReviewLoop(h.app.db, h.hookId, 'PA-302')!;
    expect(loop.state).toBe('completed');
    expect(loop.round).toBe(1);
    expect(loop.reviewer_agent).toBe(providerBId);
    expect(loop.last_review_verdict).toBe('approved');
    expect(parseFailedReviewers(loop.failed_reviewers_json)).toEqual([providerAId]);

    // 4. If ALL configured reviewers fail, `beforeStartCodingSubagent` refuses clearly instead of looping.
    upsertReviewLoop(h.app.db, {
      ...loop,
      state: 'running',
      finished_at: null,
      round: 0,
      actions_used: 0,
      failed_reviewers_json: JSON.stringify([providerAId, providerBId]),
    });
    const allExhausted = await h.app.context.reviewLoops.beforeStartCodingSubagent(
      loop.orchestrator_chat_id,
      {
        role: 'reviewer',
        cwd: loop.worktree_cwd,
        agent: providerAId,
        prompt: 'Retry when all reviewers failed.',
      },
    );
    expect(allExhausted).toMatchObject({ ok: false });
    if (allExhausted && !allExhausted.ok) {
      expect(allExhausted.error).toMatch(/all configured reviewers.*unavailable or rate-limited/i);
    }
  });

  it('tracks already-In Review status from jira_get_issue, labels-only jira_update_issue, and settlement read, while rejecting wrong issues/registries and clearing stale status', async () => {
    // 1. Wrapped `{"result":"<json string>"}` responses unwrap while ignoring free-text description.
    expect(
      extractStatusNameFromMcpResult(
        JSON.stringify({
          result: JSON.stringify({
            key: 'PA-303',
            status: { name: 'In Review' },
            description: 'Move to Done later',
          }),
        }),
      ),
    ).toBe('In Review');
    expect(
      extractStatusNameFromMcpResult(
        JSON.stringify({
          result: JSON.stringify({
            key: 'PA-303',
            description: 'Already In Review in prose only',
            status: { name: 'In Progress' },
          }),
        }),
      ),
    ).toBe('In Progress');

    // 2. End-to-end: when removeAgentReadyLabel reads a ticket that is already In Review,
    //    both the label removal and In Review observation complete with no warning notice.
    sdkDecisionForPrompt = () => ({ mode: 'complete', text: 'Done.' });
    const h = await setupHarness({
      registerMcp: true,
      createOpenAiCustomProvider: true,
      llmHandler: () => textReply('Finished without touching Jira MCP.'),
    });
    mcpServer!.issue.labels = ['ai-review', 'agent-ready', 'approve'];
    mcpServer!.issue.status = 'In Review';

    const d = await deliver(
      h.app,
      h.slug,
      h.secret,
      jiraPayload({ key: 'PA-303', labels: ['ai-review', 'agent-ready', 'approve'] }),
    );
    const deliveryId = d.json().deliveryId as string;
    await waitFor(() => readWebhookDelivery(h.app.db, deliveryId)?.status === 'succeeded', 10_000);

    expect(readReviewLoop(h.app.db, h.hookId, 'PA-303')?.jira_transitioned_in_review).toBe(1);
    expect(readReviewLoop(h.app.db, h.hookId, 'PA-303')?.jira_removed_agent_ready).toBe(1);
    expect(readWebhookDelivery(h.app.db, deliveryId)?.reason).toBeNull();
    const getCall = mcpServer!.calls.find((c) => c.tool === 'jira_get_issue');
    expect(getCall?.args.fields).toBe('labels,status');

    // 3. Direct boundary checks on onMcpToolCallResult & forwardHumanEventToLiveLoop.
    const chat = h.app.context.plannerChats.create({
      workspaceId: h.orchWorkspaceId,
      title: 'Review Loop In-Review Guard',
    });
    const now = Date.now();
    upsertReviewLoop(h.app.db, {
      id: crypto.randomUUID(),
      webhook_id: h.hookId,
      issue_key: 'PA-304',
      orchestrator_chat_id: chat.id,
      worktree_cwd: h.app.projectDir,
      worker_session_id: null,
      worker_agent_session_id: null,
      worker_agent: 'claude',
      worker_model: null,
      reviewer_session_id: null,
      reviewer_agent: null,
      reviewer_model: null,
      round: 0,
      max_rounds: 2,
      actions_used: 0,
      max_actions: 6,
      state: 'running',
      last_reviewer_family: null,
      last_review_verdict: null,
      max_rounds_hit: 0,
      workers_skip_permissions: 0,
      reviewer_baseline_head: null,
      reviewer_baseline_status: null,
      reviewer_baseline_refs: null,
      current_labels_json: JSON.stringify(['ai-review', 'agent-ready', 'approve']),
      bot_comment_ids_json: JSON.stringify([]),
      failed_reviewers_json: JSON.stringify([]),
      jira_transitioned_in_review: 0,
      jira_removed_agent_ready: 0,
      delivery_id: null,
      error: null,
      created_at: now,
      updated_at: now,
      finished_at: null,
    });
    const flag = () => readReviewLoop(h.app.db, h.hookId, 'PA-304')!.jira_transitioned_in_review;

    // Different issue key ignored.
    h.app.context.reviewLoops.onMcpToolCallResult(chat.id, {
      toolName: 'jira_get_issue',
      registryId: h.mcpRegistryId!,
      toolArgs: { arguments: { issue_key: 'PA-999' } },
      resultContent: JSON.stringify({ key: 'PA-999', status: { name: 'In Review' } }),
      isError: false,
    });
    expect(flag()).toBe(0);

    // Unauthorized registry ignored.
    h.app.context.reviewLoops.onMcpToolCallResult(chat.id, {
      toolName: 'jira_get_issue',
      registryId: 'decoy-registry-id',
      toolArgs: { arguments: { issue_key: 'PA-304' } },
      resultContent: JSON.stringify({ key: 'PA-304', status: { name: 'In Review' } }),
      isError: false,
    });
    expect(flag()).toBe(0);

    // Labels-only jira_update_issue (no `transition` arg) with structured `In Review` sets 1.
    h.app.context.reviewLoops.onMcpToolCallResult(chat.id, {
      toolName: 'jira_update_issue',
      registryId: h.mcpRegistryId!,
      toolArgs: {
        arguments: { issue_key: 'PA-304', fields: JSON.stringify({ labels: ['ai-review', 'approve'] }) },
      },
      resultContent: JSON.stringify({
        message: 'Issue updated successfully',
        issue: { key: 'PA-304', status: { name: 'In Review' } },
      }),
      isError: false,
    });
    expect(flag()).toBe(1);

    // Labels-only jira_update_issue without a status field preserves 1.
    h.app.context.reviewLoops.onMcpToolCallResult(chat.id, {
      toolName: 'jira_update_issue',
      registryId: h.mcpRegistryId!,
      toolArgs: {
        arguments: { issue_key: 'PA-304', fields: JSON.stringify({ labels: ['ai-review', 'approve'] }) },
      },
      resultContent: 'updated PA-304',
      isError: false,
    });
    expect(flag()).toBe(1);

    // Stale replay (`syncLabels: false`) with In Progress keeps 1; live human webhook clears to 0.
    const inProgressPayload = JSON.parse(jiraPayload({ key: 'PA-304', labels: ['ai-review', 'approve'] }));
    const parsedInProgress = parseJiraEvent(inProgressPayload);
    expect(parsedInProgress.ok).toBe(true);
    const inProgressFacts = parsedInProgress.ok ? parsedInProgress.facts : (null as never);
    h.app.context.reviewLoops.forwardHumanEventToLiveLoop(
      h.hookId,
      'PA-304',
      inProgressFacts,
      inProgressPayload,
      { syncLabels: false },
    );
    expect(flag()).toBe(1);
    h.app.context.reviewLoops.forwardHumanEventToLiveLoop(
      h.hookId,
      'PA-304',
      inProgressFacts,
      inProgressPayload,
      { syncLabels: true },
    );
    expect(flag()).toBe(0);

    // Wrapped jira_get_issue sets 1; non-In Review jira_transition_issue clears to 0.
    h.app.context.reviewLoops.onMcpToolCallResult(chat.id, {
      toolName: 'jira_get_issue',
      registryId: h.mcpRegistryId!,
      toolArgs: { arguments: { issue_key: 'PA-304' } },
      resultContent: JSON.stringify({
        result: JSON.stringify({ key: 'PA-304', status: { name: 'In Review' } }),
      }),
      isError: false,
    });
    expect(flag()).toBe(1);
    h.app.context.reviewLoops.onMcpToolCallResult(chat.id, {
      toolName: 'jira_transition_issue',
      registryId: h.mcpRegistryId!,
      toolArgs: { arguments: { issue_key: 'PA-304', transition_id: '21' } },
      resultContent: 'transitioned PA-304 -> 21',
      isError: false,
    });
    expect(flag()).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Worktree-aware git ref snapshot diffing (concurrent worktree regression)
  // -------------------------------------------------------------------------

  describe('captureGitTreeSnapshot & diffGitTreeRefs (multi-worktree isolation)', () => {
    const tmpDirs: string[] = [];

    afterEach(() => {
      for (const dir of tmpDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    function initRepoWithWorktrees(): {
      root: string;
      mainRepo: string;
      reviewedWt: string;
      siblingWt: string;
    } {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-git-snapshot-'));
      tmpDirs.push(root);
      const mainRepo = path.join(root, 'repo');
      fs.mkdirSync(mainRepo);
      const git = (cwd: string, args: string[]) =>
        execFileSync('git', args, {
          cwd,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
          encoding: 'utf8',
        });

      git(mainRepo, ['init', '-b', 'master']);
      fs.writeFileSync(path.join(mainRepo, 'README.md'), 'init\n');
      git(mainRepo, ['add', 'README.md']);
      git(mainRepo, ['commit', '-m', 'init']);

      const reviewedWt = path.join(mainRepo, '.worktrees', 'epic-pa-367');
      const siblingWt = path.join(mainRepo, '.worktrees', 'epic-pa-398');
      git(mainRepo, ['worktree', 'add', '-b', 'epic/pa-367', reviewedWt]);
      git(mainRepo, ['worktree', 'add', '-b', 'epic/pa-398', siblingWt]);

      return { root, mainRepo, reviewedWt, siblingWt };
    }

    function commitIn(cwd: string, file: string, content: string, msg: string): void {
      fs.writeFileSync(path.join(cwd, file), content);
      execFileSync('git', ['add', file], { cwd });
      execFileSync('git', ['commit', '-m', msg], {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      });
    }

    it('ignores concurrent commits, new/removed worktrees, branch switches, and unrelated remote refs in sibling worktrees', async () => {
      const { mainRepo, reviewedWt, siblingWt } = initRepoWithWorktrees();
      const baseline = await captureGitTreeSnapshot(reviewedWt);
      expect(baseline).not.toBeNull();

      // 1. Concurrent commit in sibling worktree (epic/pa-398) and main checkout (master)
      commitIn(siblingWt, 'sibling.txt', 'hello\n', 'sibling commit');
      commitIn(mainRepo, 'main.txt', 'hello\n', 'main commit');

      // 2. Concurrent creation of a brand-new sibling worktree + branch
      const newSiblingWt = path.join(mainRepo, '.worktrees', 'epic-pa-405');
      execFileSync('git', ['worktree', 'add', '-b', 'epic/pa-405', newSiblingWt], {
        cwd: mainRepo,
      });

      // 3. Concurrent update of an unrelated remote-tracking ref (e.g. git fetch / sibling push)
      const siblingHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: siblingWt,
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['update-ref', 'refs/remotes/origin/epic/pa-398', siblingHead], {
        cwd: mainRepo,
      });
      execFileSync('git', ['update-ref', 'refs/remotes/origin/unrelated-pr', siblingHead], {
        cwd: mainRepo,
      });

      const after1 = await captureGitTreeSnapshot(reviewedWt);
      expect(after1).not.toBeNull();
      expect(after1!.head).toBe(baseline!.head);
      expect(after1!.status).toBe(baseline!.status);
      expect(diffGitTreeRefs(baseline!.refs, after1!.refs)).toEqual([]);

      // 4. Concurrent removal of a sibling worktree while keeping its local branch
      execFileSync('git', ['worktree', 'remove', siblingWt], { cwd: mainRepo });
      const after2 = await captureGitTreeSnapshot(reviewedWt);
      expect(after2).not.toBeNull();
      expect(diffGitTreeRefs(baseline!.refs, after2!.refs)).toEqual([]);
    });

    it('still catches rogue branches, tags, HEAD detachment, and pushing the reviewed branch', async () => {
      const { mainRepo, reviewedWt } = initRepoWithWorktrees();
      const baseline = await captureGitTreeSnapshot(reviewedWt);
      expect(baseline).not.toBeNull();

      // 1. Rogue local branch created in reviewed worktree
      execFileSync('git', ['branch', 'rogue-branch'], { cwd: reviewedWt });
      const afterBranch = await captureGitTreeSnapshot(reviewedWt);
      const branchDiff = diffGitTreeRefs(baseline!.refs, afterBranch!.refs);
      expect(branchDiff).toEqual(['refs/heads/rogue-branch']);
      expect(formatChangedGitRefs(branchDiff)).toBe('git refs changed: refs/heads/rogue-branch');
      execFileSync('git', ['branch', '-D', 'rogue-branch'], { cwd: reviewedWt });

      // 2. Rogue tag created in reviewed worktree
      execFileSync('git', ['tag', 'rogue-tag'], { cwd: reviewedWt });
      const afterTag = await captureGitTreeSnapshot(reviewedWt);
      expect(diffGitTreeRefs(baseline!.refs, afterTag!.refs)).toEqual(['refs/tags/rogue-tag']);
      execFileSync('git', ['tag', '-d', 'rogue-tag'], { cwd: reviewedWt });

      // 3. Updating the reviewed branch's own remote-tracking ref (simulates reviewer `git push`)
      const reviewedHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: reviewedWt,
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['update-ref', 'refs/remotes/origin/epic/pa-367', reviewedHead], {
        cwd: reviewedWt,
      });
      const afterPush = await captureGitTreeSnapshot(reviewedWt);
      expect(diffGitTreeRefs(baseline!.refs, afterPush!.refs)).toEqual([
        'refs/remotes/origin/epic/pa-367',
      ]);
      execFileSync('git', ['update-ref', '-d', 'refs/remotes/origin/epic/pa-367'], {
        cwd: mainRepo,
      });

      // 4. Detaching HEAD at the exact same commit SHA (HEAD SHA and git status stay identical)
      execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: reviewedWt });
      const afterDetach = await captureGitTreeSnapshot(reviewedWt);
      expect(afterDetach!.head).toBe(baseline!.head);
      expect(afterDetach!.status).toBe(baseline!.status);
      expect(diffGitTreeRefs(baseline!.refs, afterDetach!.refs)).toEqual([
        'HEAD (refs/heads/epic/pa-367 → detached)',
      ]);
    });

    it('remains backward-compatible when baseline refs came from legacy plain-text for-each-ref format', async () => {
      const { reviewedWt, siblingWt } = initRepoWithWorktrees();
      const legacyBaselineRefs = execFileSync(
        'git',
        ['for-each-ref', '--format=%(refname) %(objectname)'],
        { cwd: reviewedWt, encoding: 'utf8' },
      );

      // Concurrent sibling commit must still be ignored against a legacy baseline
      commitIn(siblingWt, 'sibling2.txt', 'ok\n', 'sibling commit');
      const afterSibling = await captureGitTreeSnapshot(reviewedWt);
      expect(diffGitTreeRefs(legacyBaselineRefs, afterSibling!.refs)).toEqual([]);

      // Rogue branch is still caught against a legacy baseline
      execFileSync('git', ['branch', 'legacy-rogue'], { cwd: reviewedWt });
      const afterRogue = await captureGitTreeSnapshot(reviewedWt);
      expect(diffGitTreeRefs(legacyBaselineRefs, afterRogue!.refs)).toEqual([
        'refs/heads/legacy-rogue',
      ]);
    });
  });
});
