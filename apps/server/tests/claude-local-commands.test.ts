import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  CLAUDE_TERMINAL_ONLY_COMMANDS,
  PROTOCOL_VERSION,
  TERMINAL_ONLY_COMMANDS_BY_AGENT,
  isAutoApprovingAgentMode,
  isNoContextSlashCommand,
  type AgentEvent,
  type ServerMessage,
  type SessionInfo,
} from '@pocketagent/protocol';
import { readSessionRow } from '../src/db/index.js';
import type { StructuredLikeSession } from '../src/sessions/manager.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

interface RecordedQueryCall {
  options: Record<string, unknown>;
  pushServerMessage: (msg: unknown) => void;
}

const receivedSdkPrompts: unknown[] = [];
const recordedQueryCalls: RecordedQueryCall[] = [];
const setPermissionModeCalls: string[] = [];
const reconnectMcpCalls: string[] = [];
const toggleMcpCalls: Array<{ serverName: string; enabled: boolean }> = [];
const stopTaskCalls: string[] = [];
let reloadSkillsCalls = 0;
let reloadPluginsCalls = 0;

let sdkCapabilities = {
  accountInfo: true,
  getContextUsage: true,
  supportedAgents: true,
  mcpServerStatus: true,
  reloadSkills: true,
  reloadPlugins: true,
};

let mockedCommands: unknown[] = [];
let mockedAccountInfo: Record<string, unknown> = {};
let mockedContextUsage: Record<string, unknown> = {};
let mockedAgents: unknown[] = [];
let mockedMcpServers: Array<Record<string, unknown>> = [];
let mockedReloadSkillsResponse: Record<string, unknown> = {};
let mockedReloadPluginsResponse: Record<string, unknown> = {};

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (arg: { prompt: AsyncIterable<unknown>; options?: Record<string, unknown> }) => {
    const serverQueue: unknown[] = [];
    let notifyServer: (() => void) | null = null;
    const pushServerMessage = (msg: unknown): void => {
      serverQueue.push(msg);
      const wake = notifyServer;
      notifyServer = null;
      wake?.();
    };
    const signal = (arg.options?.abortController as AbortController | undefined)?.signal;

    recordedQueryCalls.push({ options: arg.options ?? {}, pushServerMessage });

    // Drain prompt input stream concurrently so any real prompt sent to the model
    // is recorded immediately in `receivedSdkPrompts` and produces a result turn.
    void (async () => {
      for await (const msg of arg.prompt) {
        receivedSdkPrompts.push(msg);
        pushServerMessage({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          duration_ms: 1200,
          total_cost_usd: 0.0125,
          usage: { input_tokens: 500, output_tokens: 150 },
        });
      }
    })();

    const handle: Record<string, unknown> = {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'claude_conv_pa233',
          model: 'claude-sonnet-4-6',
          cwd: arg.options?.cwd ?? '/tmp',
          permissionMode: arg.options?.permissionMode ?? 'default',
        };
        while (!signal?.aborted) {
          if (serverQueue.length === 0) {
            await new Promise<void>((resolve) => {
              notifyServer = resolve;
              signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            continue;
          }
          yield serverQueue.shift();
        }
      },
      interrupt: async () => {},
      setPermissionMode: async (mode: string) => {
        setPermissionModeCalls.push(mode);
      },
      supportedModels: async () => [],
      supportedCommands: async () => mockedCommands,
      setModel: async () => {},
      applyFlagSettings: async () => {},
      reconnectMcpServer: async (serverName: string) => {
        reconnectMcpCalls.push(serverName);
        const found = mockedMcpServers.find((s) => s.name === serverName);
        if (found) found.status = 'connected';
      },
      toggleMcpServer: async (serverName: string, enabled: boolean) => {
        toggleMcpCalls.push({ serverName, enabled });
        const found = mockedMcpServers.find((s) => s.name === serverName);
        if (found) found.status = enabled ? 'connected' : 'disabled';
      },
      stopTask: async (taskId: string) => {
        stopTaskCalls.push(taskId);
      },
    };

    if (sdkCapabilities.accountInfo) {
      handle.accountInfo = async () => mockedAccountInfo;
    }
    if (sdkCapabilities.getContextUsage) {
      handle.getContextUsage = async () => mockedContextUsage;
    }
    if (sdkCapabilities.supportedAgents) {
      handle.supportedAgents = async () => mockedAgents;
    }
    if (sdkCapabilities.mcpServerStatus) {
      handle.mcpServerStatus = async () => mockedMcpServers;
    }
    if (sdkCapabilities.reloadSkills) {
      handle.reloadSkills = async () => {
        reloadSkillsCalls++;
        return mockedReloadSkillsResponse;
      };
    }
    if (sdkCapabilities.reloadPlugins) {
      handle.reloadPlugins = async () => {
        reloadPluginsCalls++;
        return mockedReloadPluginsResponse;
      };
    }

    return handle;
  },
}));

describe('PA-233 Claude local slash commands', () => {
  let t: TestApp;
  let baseUrl: string;
  let extraDirInsideWorkspace: string;
  let outsideDir: string;
  const openSockets: WebSocket[] = [];

  beforeEach(async () => {
    receivedSdkPrompts.length = 0;
    recordedQueryCalls.length = 0;
    setPermissionModeCalls.length = 0;
    reconnectMcpCalls.length = 0;
    toggleMcpCalls.length = 0;
    stopTaskCalls.length = 0;
    reloadSkillsCalls = 0;
    reloadPluginsCalls = 0;
    sdkCapabilities = {
      accountInfo: true,
      getContextUsage: true,
      supportedAgents: true,
      mcpServerStatus: true,
      reloadSkills: true,
      reloadPlugins: true,
    };
    mockedCommands = [
      { name: 'clear', description: 'Clear history', argumentHint: '', aliases: [] },
      { name: 'mcp', description: 'Manage MCP servers', argumentHint: '', aliases: [] },
      { name: 'review', description: 'Review changes', argumentHint: '<pr>', aliases: [] },
    ];
    mockedAccountInfo = {
      email: 'dev@example.com',
      organization: 'Acme Corp',
      subscriptionType: 'max',
      apiProvider: 'firstParty',
    };
    mockedContextUsage = {
      totalTokens: 42_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 21,
      model: 'claude-sonnet-4-6',
      categories: [
        { name: 'System prompt', tokens: 12_000, color: '#fff' },
        { name: 'Messages', tokens: 30_000, color: '#0ff' },
      ],
      gridRows: [],
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
      autoCompactThreshold: 160_000,
      apiUsage: {
        input_tokens: 40_000,
        output_tokens: 2_000,
        cache_creation_input_tokens: 5_000,
        cache_read_input_tokens: 25_000,
      },
    };
    mockedAgents = [
      { name: 'Explore', description: 'Fast codebase explorer', model: 'haiku' },
      { name: 'Plan', description: 'Software architect planner' },
    ];
    mockedMcpServers = [
      {
        name: 'jira',
        status: 'connected',
        scope: 'user',
        serverInfo: { name: 'mcp-atlassian', version: '1.2.3' },
        tools: [
          { name: 'jira_get_issue', description: 'Fetch a Jira issue' },
          { name: 'jira_add_comment', description: 'Comment on a Jira issue' },
        ],
      },
      {
        name: 'bamboo',
        status: 'failed',
        scope: 'project',
        error: 'ECONNREFUSED 127.0.0.1:8085',
      },
    ];
    mockedReloadSkillsResponse = {
      skills: [{ name: 'deploy', description: 'Deploy service', argumentHint: '' }],
    };
    mockedReloadPluginsResponse = {
      commands: [
        { name: 'clear', description: 'Clear history', argumentHint: '', aliases: [] },
        { name: 'myplug:check', description: 'Plugin check', argumentHint: '', aliases: [] },
      ],
      agents: [{ name: 'PlugAgent', description: 'Plugin subagent' }],
      plugins: [{ name: 'myplug', path: '/plugins/myplug', version: '2.0.0' }],
      mcpServers: [{ name: 'jira', status: 'connected' }],
      error_count: 0,
    };

    t = await createTestApp();
    extraDirInsideWorkspace = path.join(t.workspaceRoot, 'sibling-repo');
    fs.mkdirSync(extraDirInsideWorkspace);
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa233-outside-'));

    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = t.app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    baseUrl = `ws://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) {
      try {
        sock.terminate();
      } catch {
        // ignore
      }
    }
    await t.cleanup();
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  function openWs(): Promise<{ ws: WebSocket; messages: ServerMessage[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${baseUrl}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: t.cookie },
      });
      openSockets.push(ws);
      const messages: ServerMessage[] = [];
      ws.on('message', (data) => {
        messages.push(JSON.parse(data.toString()) as ServerMessage);
      });
      ws.once('open', () => resolve({ ws, messages }));
      ws.once('error', reject);
    });
  }

  async function createClaudeSession(payloadOverrides: Record<string, unknown> = {}) {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: {
        agent: 'claude',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        ...payloadOverrides,
      },
    });
    expect(res.statusCode).toBe(201);
    const info = res.json() as SessionInfo;
    const session = t.context.sessions.getOrThrow(info.id) as StructuredLikeSession;
    await waitFor(() =>
      session.buffer.replayAfter(0).events.some((e) => e.event.kind === 'commands_available'),
    );
    return { info, session };
  }

  function commandOutputs(messages: readonly ServerMessage[]): string[] {
    return messages
      .filter(
        (m): m is Extract<ServerMessage, { type: 'agent_event' }> =>
          m.type === 'agent_event' && m.event.kind === 'command_output',
      )
      .map((m) => (m.event as Extract<AgentEvent, { kind: 'command_output' }>).text);
  }

  it('registers all Claude local commands and terminal-only entries, and skips passive note context for them', () => {
    const names = CLAUDE_LOCAL_SLASH_COMMAND_DESCRIPTORS.map((d) => d.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'permissions',
        'status',
        'agents',
        'mcp',
        'tasks',
        'resume',
        'export',
        'cost',
        'help',
        'add-dir',
        'reload-skills',
        'reload-plugins',
      ]),
    );
    for (const cmd of [...names, 'bashes']) {
      expect(isNoContextSlashCommand(`/${cmd}`)).toBe(true);
      expect(isNoContextSlashCommand(`/${cmd} some-arg`)).toBe(true);
    }
    const terminalOnlyNames = TERMINAL_ONLY_COMMANDS_BY_AGENT.claude.map((c) => c.name);
    expect(terminalOnlyNames).toEqual(
      expect.arrayContaining(['theme', 'vim', 'ide', 'terminal-setup']),
    );
    expect(CLAUDE_TERMINAL_ONLY_COMMANDS.length).toBeGreaterThanOrEqual(10);
    expect(isAutoApprovingAgentMode('default')).toBe(false);
    expect(isAutoApprovingAgentMode('plan')).toBe(false);
    expect(isAutoApprovingAgentMode('dontAsk')).toBe(false);
    expect(isAutoApprovingAgentMode('acceptEdits')).toBe(true);
    expect(isAutoApprovingAgentMode('auto')).toBe(true);
    expect(isAutoApprovingAgentMode('bypassPermissions')).toBe(true);
  });

  it('backs /permissions with SDK setPermissionMode, emits modes_available/mode_changed, and enforces skip-permissions disclosure', async () => {
    const { info, session } = await createClaudeSession();
    expect(info.skipPermissionsEnabled).toBe(false);
    expect(info.agentMode).toBe('default');

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: info.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    const replayEvents = session.buffer.replayAfter(0).events.map((e) => e.event);
    const modesEvt = replayEvents.find((e) => e.kind === 'modes_available');
    expect(modesEvt?.kind).toBe('modes_available');
    if (modesEvt?.kind === 'modes_available') {
      const modeIds = modesEvt.modes.map((m) => m.id);
      expect(modeIds).toEqual(['default', 'plan', 'acceptEdits', 'auto', 'dontAsk']);
      // bypassPermissions is omitted unless started with skipPermissions or global bypass.
      expect(modeIds).not.toContain('bypassPermissions');
    }

    // Bare /permissions lists current mode and available modes without a model turn
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'permissions', args: '' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Active mode: `default`')));

    // /permissions accept-edits normalizes alias, calls SDK setPermissionMode('acceptEdits'),
    // flips skipPermissionsEnabled disclosure on, and latches sticky skip_permissions in SQLite
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/permissions accept-edits' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('switched to `acceptEdits`')));
    expect(setPermissionModeCalls).toEqual(['acceptEdits']);

    const afterAuto = t.context.sessions.find(info.id);
    expect(afterAuto?.agentMode).toBe('acceptEdits');
    expect(afterAuto?.skipPermissionsEnabled).toBe(true);
    expect(readSessionRow(t.db, info.id)?.skip_permissions).toBe(1);
    expect(readSessionRow(t.db, info.id)?.mode).toBe('acceptEdits');

    // Switching back to plan via the same WS `mode` control as agy clears live disclosure,
    // while SQLite keeps the sticky historical record
    ws.send(JSON.stringify({ type: 'mode', sessionId: info.id, mode: 'plan' }));
    await waitFor(() => setPermissionModeCalls.includes('plan'));
    await waitFor(() => t.context.sessions.find(info.id)?.agentMode === 'plan');
    expect(t.context.sessions.find(info.id)?.skipPermissionsEnabled).toBe(false);
    expect(readSessionRow(t.db, info.id)?.skip_permissions).toBe(1);

    // Refuses bypassPermissions on a non-bypass session
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'permissions', args: 'bypassPermissions' }));
    await waitFor(() =>
      commandOutputs(messages).some((t) => t.includes('Cannot switch to bypassPermissions')),
    );
    expect(setPermissionModeCalls).not.toContain('bypassPermissions');
    expect(receivedSdkPrompts).toHaveLength(0);
  });

  it('backs /status, /agents, /mcp, /tasks (/bashes), /cost, /help, /reload-skills, and /reload-plugins with SDK calls and zero model turns', async () => {
    const { info } = await createClaudeSession();
    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: info.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    // 1. /status -> session info + accountInfo() + getContextUsage() + live context_usage event
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/status' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('dev@example.com')));
    const statusOut = commandOutputs(messages).find((t) => t.includes('dev@example.com'))!;
    expect(statusOut).toContain('Acme Corp');
    expect(statusOut).toContain('42,000 / 200,000');
    expect(statusOut).toContain('claude_conv_pa233');
    expect(
      messages.some(
        (m) =>
          m.type === 'agent_event' &&
          m.event.kind === 'context_usage' &&
          m.event.usedTokens === 42_000 &&
          m.event.contextWindow === 200_000,
      ),
    ).toBe(true);

    // 2. /agents -> supportedAgents() with optional filter
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'agents', args: 'explore' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('**Explore**')));
    const agentsOut = commandOutputs(messages).find((t) => t.includes('**Explore**'))!;
    expect(agentsOut).toContain('haiku');
    expect(agentsOut).not.toContain('**Plan**');

    // 3. /mcp status, info, reconnect, disable, enable
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/mcp' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('### MCP Servers (2)')));
    const mcpStatus = commandOutputs(messages).find((t) => t.includes('### MCP Servers (2)'))!;
    expect(mcpStatus).toContain('**jira**');
    expect(mcpStatus).toContain('ECONNREFUSED');

    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'mcp', args: 'info jira' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('jira_get_issue')));

    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'mcp', args: 'reconnect bamboo' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Reconnected MCP server **bamboo**')));
    expect(reconnectMcpCalls).toEqual(['bamboo']);

    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'mcp', args: 'disable jira' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Disabled MCP server **jira**')));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'mcp', args: 'enable jira' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Enabled MCP server **jira**')));
    expect(toggleMcpCalls).toEqual([
      { serverName: 'jira', enabled: false },
      { serverName: 'jira', enabled: true },
    ]);

    // 4. /tasks and /bashes -> tracked background tasks + stopTask
    const queryCall = recordedQueryCalls[0]!;
    queryCall.pushServerMessage({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [
        { task_id: 'bg_1', task_type: 'bash', description: 'pnpm test --watch' },
        { task_id: 'bg_2', task_type: 'agent', description: 'Analyze logs' },
      ],
    });
    await waitFor(() => {
      const s = t.context.sessions.find(info.id);
      return (s?.backgroundCommands?.length ?? 0) === 2;
    });

    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/bashes' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('pnpm test --watch')));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'tasks', args: 'stop 1' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Stopped background task `bg_1`')));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'bashes', args: 'stop all' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Stopped 2 background tasks')));
    expect(stopTaskCalls).toEqual(['bg_1', 'bg_1', 'bg_2']);

    // Clear background tasks so session returns idle cleanly
    queryCall.pushServerMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });

    // 5. /cost -> usage summary (without sending a model turn)
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'cost', args: '' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('### Usage & Cost')));
    const costOut = commandOutputs(messages).find((t) => t.includes('### Usage & Cost'))!;
    expect(costOut).toContain('Prompt cache: 25,000 read');

    // 6. /help -> merged list (PocketAgent, agent, terminal-only)
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/help' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('**PocketAgent-handled**')));
    const helpOut = commandOutputs(messages).find((t) => t.includes('**PocketAgent-handled**'))!;
    expect(helpOut).toContain('`/permissions');
    expect(helpOut).toContain('`/clear`');
    expect(helpOut).toContain('**Terminal-only**');
    expect(helpOut).toContain('`/theme`');

    // 7. /reload-skills and /reload-plugins -> SDK calls + commands_available refresh
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/reload-skills' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('Reloaded 1 skill from disk')));
    expect(reloadSkillsCalls).toBe(1);

    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/reload-plugins' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('myplug@2.0.0')));
    expect(reloadPluginsCalls).toBe(1);
    await waitFor(() =>
      messages.some(
        (m) =>
          m.type === 'agent_event' &&
          m.event.kind === 'commands_available' &&
          m.event.commands.some((c) => c.name === 'myplug:check'),
      ),
    );

    // 8. /resume and /export fallbacks never leak to the model when sent over raw WS
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/resume' }));
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/export' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('conversation picker')));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes('No conversation messages')));

    // Verify ZERO prompts reached the SDK model and ZERO `user_prompt` events were emitted!
    expect(receivedSdkPrompts).toHaveLength(0);
    expect(
      messages.some((m) => m.type === 'agent_event' && m.event.kind === 'user_prompt'),
    ).toBe(false);
    // And nothing ever produced "isn't available in this environment".
    for (const text of commandOutputs(messages)) {
      expect(text.toLowerCase()).not.toContain("isn't available in this environment");
    }
  });

  it('validates /add-dir and POST /api/sessions additionalDirectories against workspace roots', async () => {
    const { info } = await createClaudeSession();
    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: info.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    // 1. Server-side /add-dir refuses directory outside workspace roots (no model turn)
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: `/add-dir ${outsideDir}` }));
    await waitFor(() =>
      commandOutputs(messages).some((t) => t.includes('outside the configured workspace roots')),
    );

    // 2. Server-side /add-dir accepts relative sibling inside workspace root and explains restart
    ws.send(JSON.stringify({ type: 'prompt', sessionId: info.id, text: '/add-dir ../sibling-repo' }));
    await waitFor(() =>
      commandOutputs(messages).some((t) => t.includes('Validated directory') && t.includes('sibling-repo')),
    );
    expect(receivedSdkPrompts).toHaveLength(0);

    // 3. HTTP validation endpoint enforces workspace roots (403 outside, 200 inside)
    const badValidate = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${info.id}/validate-dir`,
      headers: authHeaders(t.cookie),
      payload: { path: outsideDir },
    });
    expect(badValidate.statusCode).toBe(403);

    const okValidate = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${info.id}/validate-dir`,
      headers: authHeaders(t.cookie),
      payload: { path: '../sibling-repo' },
    });
    expect(okValidate.statusCode).toBe(200);
    expect(okValidate.json()).toEqual({
      path: fs.realpathSync(extraDirInsideWorkspace),
      alreadyAttached: false,
      currentDirs: [],
    });

    // 4. POST /api/sessions rejects additionalDirectories outside workspace roots (403)
    const rejectedCreate = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: {
        agent: 'claude',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
        additionalDirectories: [outsideDir],
      },
    });
    expect(rejectedCreate.statusCode).toBe(403);

    // 5. POST /api/sessions with valid additionalDirectories forwards them to SDK Options.additionalDirectories
    const { info: restarted } = await createClaudeSession({
      additionalDirectories: ['../sibling-repo', t.projectDir],
    });
    const canonicalExtra = fs.realpathSync(extraDirInsideWorkspace);
    expect(restarted.additionalDirectories).toEqual([canonicalExtra]);
    const latestQueryCall = recordedQueryCalls.at(-1)!;
    expect(latestQueryCall.options.additionalDirectories).toEqual([canonicalExtra]);
  });

  it('applies the exact same local commands and terminal-only entries to custom-claude:* providers', async () => {
    const variantId = 'custom-claude:deepseek-pa233';
    t.context.agents.registerCustomProvider({
      id: variantId,
      name: 'Claude Code (DeepSeek)',
      baseUrl: 'https://example.invalid/anthropic',
      apiKey: 'sk-test-pa233',
      defaultModel: 'deepseek-chat',
      smallModel: 'deepseek-chat',
      models: ['deepseek-chat'],
      allowUnattended: false,
    });

    const { info: stockInfo, session: stockSession } = await createClaudeSession({ agent: 'claude' });
    const { info: variantInfo, session: variantSession } = await createClaudeSession({ agent: variantId });

    const stockCmds = stockSession.buffer
      .replayAfter(0)
      .events.find((e) => e.event.kind === 'commands_available');
    const variantCmds = variantSession.buffer
      .replayAfter(0)
      .events.find((e) => e.event.kind === 'commands_available');
    expect(stockCmds?.event).toEqual(variantCmds?.event);

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: variantInfo.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    ws.send(JSON.stringify({ type: 'prompt', sessionId: variantInfo.id, text: '/status' }));
    ws.send(JSON.stringify({ type: 'prompt', sessionId: variantInfo.id, text: '/cost' }));
    await waitFor(() => commandOutputs(messages).some((t) => t.includes(variantId)));
    await waitFor(() =>
      commandOutputs(messages).some((t) => t.includes('Anthropic list pricing')),
    );
    expect(receivedSdkPrompts).toHaveLength(0);
    expect(stockInfo.id).not.toBe(variantInfo.id);
  });

  it('falls back gracefully when optional SDK control methods are absent on older SDK builds', async () => {
    sdkCapabilities = {
      accountInfo: false,
      getContextUsage: false,
      supportedAgents: false,
      mcpServerStatus: false,
      reloadSkills: false,
      reloadPlugins: false,
    };

    const { info } = await createClaudeSession();
    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: info.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'status', args: '' }));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'agents', args: '' }));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'mcp', args: '' }));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'reload-skills', args: '' }));
    ws.send(JSON.stringify({ type: 'local_command', sessionId: info.id, name: 'reload-plugins', args: '' }));

    await waitFor(() => commandOutputs(messages).length >= 5);
    const outs = commandOutputs(messages);
    expect(outs.some((t) => t.includes('### Session Status'))).toBe(true);
    expect(outs.some((t) => t.includes('not supported by this Claude SDK build'))).toBe(true);
    expect(receivedSdkPrompts).toHaveLength(0);
  });
});
