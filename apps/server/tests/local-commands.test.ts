import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  PROTOCOL_VERSION,
  appendNoteContextToPrompt,
  applyTerminalOnlyCommands,
  canonicalSlashCommandAgent,
  getTerminalOnlyCommandsForAgent,
  isNoContextSlashCommand,
  localCommandAppliesToAgent,
  mergeLocalSlashCommands,
  mergeSlashCommandsForAgent,
  parseSlashCommandInvocation,
  type AgentCommandsResponse,
  type ServerMessage,
  type SlashCommandInfo,
  type TerminalOnlySlashCommand,
} from '@pocketagent/protocol';
import { readQueuedPrompts } from '../src/db/index.js';
import { createServerLocalCommandRegistry } from '../src/sessions/local-commands.js';
import type { StructuredLikeSession } from '../src/sessions/manager.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

let mockedClaudeCommands: unknown[] = [];
const receivedSdkPrompts: unknown[] = [];

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (arg: {
    prompt: AsyncIterable<unknown>;
    options?: { abortController?: AbortController };
  }) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 'sess_pa232' };
      const signal = arg.options?.abortController?.signal;
      for await (const msg of arg.prompt) {
        receivedSdkPrompts.push(msg);
        // Stay mid-turn until aborted when a prompt says "hold-tree" so we can
        // verify local commands bypass the working-tree prompt queue.
        const text =
          typeof msg === 'object' &&
          msg !== null &&
          'message' in msg &&
          typeof (msg as { message?: { content?: unknown } }).message?.content === 'string'
            ? (msg as { message: { content: string } }).message.content
            : '';
        if (text.includes('hold-tree')) {
          await new Promise<void>((resolve) => {
            if (!signal || signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return;
        }
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          duration_ms: 1,
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      }
    },
    interrupt: async () => {},
    setPermissionMode: async () => {},
    supportedModels: async () => [],
    supportedCommands: async () => mockedClaudeCommands,
    setModel: async () => {},
    applyFlagSettings: async () => {},
  }),
}));

describe('PA-232 protocol local slash command helpers', () => {
  it('parses leading slash command invocations and ignores non-commands', () => {
    expect(parseSlashCommandInvocation('/artifact')).toEqual({
      name: 'artifact',
      args: '',
      raw: '/artifact',
    });
    expect(parseSlashCommandInvocation('  /ARTIFACTS   plan.md  ')).toEqual({
      name: 'artifacts',
      args: 'plan.md',
      raw: '/ARTIFACTS   plan.md',
    });
    expect(parseSlashCommandInvocation('/mcp reconnect jira')).toEqual({
      name: 'mcp',
      args: 'reconnect jira',
      raw: '/mcp reconnect jira',
    });
    expect(parseSlashCommandInvocation('run /artifact please')).toBeNull();
    expect(parseSlashCommandInvocation('/')).toBeNull();
    expect(parseSlashCommandInvocation('')).toBeNull();
  });

  it('maps custom-claude:* providers onto the claude agent family', () => {
    expect(canonicalSlashCommandAgent('claude')).toBe('claude');
    expect(canonicalSlashCommandAgent('custom-claude:deepseek-abc')).toBe('claude');
    expect(canonicalSlashCommandAgent('agy')).toBe('agy');
    expect(localCommandAppliesToAgent(['claude'], 'custom-claude:deepseek-abc')).toBe(true);
    expect(localCommandAppliesToAgent(['claude'], 'agy')).toBe(false);
    expect(localCommandAppliesToAgent(['*'], 'pi')).toBe(true);
  });

  it('merges local commands with dedupe, letting the agent entry win its slot and labelling source PocketAgent', () => {
    const agentCommands: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear history', argumentHint: '', aliases: [], source: 'builtin' },
      {
        name: 'mcp',
        description: 'Manage MCP servers',
        argumentHint: '',
        aliases: [],
        source: 'builtin',
        availability: 'terminal-only',
        availabilityReason: 'Needs TUI',
      },
      { name: 'review', description: 'Code review', argumentHint: '<pr>', aliases: [], source: 'skill' },
    ];

    const merged = mergeLocalSlashCommands(agentCommands, [
      {
        name: 'artifact',
        aliases: ['artifacts'],
        description: 'Open session artifacts',
        argumentHint: '[name]',
      },
      {
        name: 'mcp',
        aliases: ['servers'],
        description: 'Fallback MCP description',
        argumentHint: '[status|reconnect]',
      },
    ]);

    // Unlisted local command is prepended with source 'pocketagent'; existing
    // agent command keeps its original relative slot after `clear` and before `review`.
    expect(merged.map((c) => c.name)).toEqual(['artifact', 'clear', 'mcp', 'review']);
    expect(merged[0]).toEqual({
      name: 'artifact',
      description: 'Open session artifacts',
      argumentHint: '[name]',
      aliases: ['artifacts'],
      source: 'pocketagent',
    });
    expect(merged[2]).toEqual({
      name: 'mcp',
      description: 'Manage MCP servers',
      argumentHint: '[status|reconnect]',
      aliases: ['servers'],
      source: 'pocketagent',
    });
    expect(merged[2]?.availability).toBeUndefined();
    expect(merged[2]?.availabilityReason).toBeUndefined();
  });

  it('dedupes when matching by alias and fills missing description without duplicating aliases', () => {
    const agentCommands: SlashCommandInfo[] = [
      { name: 'artifacts', description: '', argumentHint: '', aliases: [], source: 'builtin' },
    ];
    const merged = mergeLocalSlashCommands(agentCommands, [
      {
        name: 'artifact',
        aliases: ['artifacts'],
        description: 'Open session artifacts',
        argumentHint: '[name]',
      },
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual({
      name: 'artifacts',
      description: 'Open session artifacts',
      argumentHint: '[name]',
      aliases: ['artifact'],
      source: 'pocketagent',
    });
  });

  it('applies per-agent terminal-only table without overriding PocketAgent-handled commands', () => {
    const terminalOnly: TerminalOnlySlashCommand[] = [
      { name: 'theme', description: 'Change TUI theme', reason: 'Interactive TUI only' },
      { name: 'vim', description: 'Toggle Vim mode' },
      { name: 'mcp', description: 'MCP TUI', reason: 'Interactive TUI only' },
    ];
    const agentCommands: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'vim', description: 'Vim keybindings', argumentHint: '', aliases: [], source: 'builtin' },
    ];

    const merged = mergeSlashCommandsForAgent(agentCommands, {
      agentId: 'custom-claude:deepseek',
      localCommands: [{ name: 'mcp', description: 'Inspect MCP servers' }],
      terminalOnlyByAgent: { claude: terminalOnly },
    });

    // `mcp` is handled locally so it stays available with source 'pocketagent'.
    const mcp = merged.find((c) => c.name === 'mcp');
    expect(mcp?.source).toBe('pocketagent');
    expect(mcp?.availability).toBeUndefined();

    // `vim` was advertised by the agent: keeps its slot/description, marked terminal-only.
    const vim = merged.find((c) => c.name === 'vim');
    expect(vim).toMatchObject({
      name: 'vim',
      description: 'Vim keybindings',
      source: 'builtin',
      availability: 'terminal-only',
    });

    // `theme` was absent from the agent list: appended as terminal-only with reason.
    const theme = merged.find((c) => c.name === 'theme');
    expect(theme).toEqual({
      name: 'theme',
      description: 'Change TUI theme',
      argumentHint: '',
      aliases: [],
      source: 'builtin',
      availability: 'terminal-only',
      availabilityReason: 'Interactive TUI only',
    });

    // Idempotent when applied twice (e.g. server then browser).
    const twice = applyTerminalOnlyCommands(merged, getTerminalOnlyCommandsForAgent('custom-claude:deepseek', { claude: terminalOnly }));
    expect(twice).toEqual(merged);
  });

  it('keeps isNoContextSlashCommand in step with local commands (including with arguments)', () => {
    const noteCtx = { notePath: 'Notes/Plan.md', selection: null };

    // Built-in local command `/artifact` and alias `/artifacts` skip note context
    // even when given an argument and even without `advertisedCommands`.
    expect(isNoContextSlashCommand('/artifact')).toBe(true);
    expect(isNoContextSlashCommand('/artifact implementation_plan.md')).toBe(true);
    expect(isNoContextSlashCommand('/artifacts choice-a.png')).toBe(true);
    expect(appendNoteContextToPrompt('/artifact plan.md', noteCtx)).toBe('/artifact plan.md');

    // Dynamically advertised `source: 'pocketagent'` local commands also skip
    // note context even when carrying arguments, while custom prompt commands
    // carrying arguments keep note context.
    const advertised: SlashCommandInfo[] = [
      {
        name: 'custom-local',
        description: 'Local helper',
        argumentHint: '<arg>',
        aliases: ['clocal'],
        source: 'pocketagent',
      },
      {
        name: 'review',
        description: 'Prompt-backed review skill',
        argumentHint: '<focus>',
        aliases: [],
        source: 'skill',
      },
    ];
    expect(isNoContextSlashCommand('/custom-local foo bar', advertised)).toBe(true);
    expect(isNoContextSlashCommand('/clocal baz', advertised)).toBe(true);
    expect(appendNoteContextToPrompt('/custom-local foo bar', noteCtx, advertised)).toBe('/custom-local foo bar');

    expect(isNoContextSlashCommand('/review', advertised)).toBe(true);
    expect(isNoContextSlashCommand('/review check edge cases', advertised)).toBe(false);
    expect(appendNoteContextToPrompt('/review check edge cases', noteCtx, advertised)).toContain(
      '[Current note: Notes/Plan.md]',
    );
  });
});

describe('PA-232 server local command registry and WS intercept', () => {
  let t: TestApp;
  let baseUrl: string;
  const openSockets: WebSocket[] = [];

  beforeEach(async () => {
    mockedClaudeCommands = [
      { name: 'clear', description: 'Clear history', argumentHint: '', aliases: [] },
      { name: 'status', description: 'Session status', argumentHint: '', aliases: [] },
    ];
    receivedSdkPrompts.length = 0;
    t = await createTestApp();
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

  it('augments live commands_available and cached HTTP reads with server local and terminal-only entries', async () => {
    t.context.localCommands.register({
      name: 'status',
      aliases: ['st'],
      description: 'PocketAgent status override',
      agents: ['claude'],
      handler: () => ({ kind: 'command_output', text: 'status ok' }),
    });
    t.context.localCommands.register({
      name: 'diag',
      description: 'Run diagnostics',
      agents: ['claude'],
      handler: () => ({ kind: 'command_output', text: 'diag ok' }),
    });
    t.context.localCommands.registerTerminalOnly('claude', [
      { name: 'theme', description: 'Switch TUI theme', reason: 'Terminal TUI only' },
      { name: 'status', description: 'Should not override local status' },
    ]);

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: t.projectDir, cols: 80, rows: 24, transport: 'structured' },
    });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().id as string;

    const session = t.context.sessions.getOrThrow(sessionId) as StructuredLikeSession;
    await waitFor(() =>
      session.buffer.replayAfter(0).events.some((e) => e.event.kind === 'commands_available'),
    );

    const commandsEvent = session.buffer
      .replayAfter(0)
      .events.map((e) => e.event)
      .find((e) => e.kind === 'commands_available');
    expect(commandsEvent?.kind).toBe('commands_available');
    const commands =
      commandsEvent && commandsEvent.kind === 'commands_available' ? commandsEvent.commands : [];

    // `diag` prepended as PocketAgent; `status` kept its agent slot after `clear`
    // and was promoted to PocketAgent (not terminal-only); `theme` appended as terminal-only.
    const diagIdx = commands.findIndex((c) => c.name === 'diag');
    const clearIdx = commands.findIndex((c) => c.name === 'clear');
    const statusIdx = commands.findIndex((c) => c.name === 'status');
    const themeIdx = commands.findIndex((c) => c.name === 'theme');
    expect(diagIdx).toBeGreaterThanOrEqual(0);
    expect(diagIdx).toBeLessThan(clearIdx);
    expect(clearIdx).toBeLessThan(statusIdx);
    expect(statusIdx).toBeLessThan(themeIdx);
    expect(commands[diagIdx]?.source).toBe('pocketagent');
    expect(commands[statusIdx]).toMatchObject({
      name: 'status',
      description: 'Session status',
      aliases: ['st'],
      source: 'pocketagent',
    });
    expect(commands[statusIdx]?.availability).toBeUndefined();
    expect(commands[themeIdx]).toMatchObject({
      name: 'theme',
      availability: 'terminal-only',
      availabilityReason: 'Terminal TUI only',
    });

    // Cached HTTP endpoint matches live augmented commands identically.
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/agents/claude/commands?cwd=${encodeURIComponent(t.projectDir)}`,
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as AgentCommandsResponse).commands).toEqual(commands);
  });

  it('executes local_command WS frames and intercepts matching prompt frames before promptQueue.submit without ever producing a user_prompt', async () => {
    const calls: Array<{ command: string; invokedAs: string; args: string }> = [];
    t.context.localCommands.register({
      name: 'status',
      aliases: ['st'],
      description: 'Inspect session status',
      agents: ['claude'],
      handler: (ctx) => {
        calls.push({ command: ctx.command, invokedAs: ctx.invokedAs, args: ctx.args });
        return { kind: 'command_output', text: `Local status (${ctx.args || 'default'})` };
      },
    });

    // Start one session that holds the working tree busy, so any real prompt
    // sent to a second session in the same directory MUST queue in promptQueue.
    const blocker = (await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'blocker',
    })) as StructuredLikeSession;
    expect(blocker.prompt('hold-tree')).toBe(true);
    await waitFor(() => receivedSdkPrompts.length === 1);

    const target = (await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'target',
    })) as StructuredLikeSession;

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: target.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    // 1. Dedicated `local_command` WS frame runs immediately even while the tree is busy.
    ws.send(
      JSON.stringify({
        type: 'local_command',
        sessionId: target.id,
        name: 'status',
        args: 'brief',
      }),
    );
    await waitFor(() =>
      messages.some(
        (m) =>
          m.type === 'agent_event' &&
          m.event.kind === 'command_output' &&
          m.event.text === 'Local status (brief)',
      ),
    );

    // 2. Fallback `prompt` WS frame matching an alias (`/st verbose`) is ALSO
    // intercepted BEFORE `promptQueue.submit` — never queues, never hits the model.
    ws.send(
      JSON.stringify({
        type: 'prompt',
        sessionId: target.id,
        text: '/st verbose',
      }),
    );
    await waitFor(() =>
      messages.some(
        (m) =>
          m.type === 'agent_event' &&
          m.event.kind === 'command_output' &&
          m.event.text === 'Local status (verbose)',
      ),
    );

    expect(calls).toEqual([
      { command: 'status', invokedAs: 'status', args: 'brief' },
      { command: 'status', invokedAs: 'st', args: 'verbose' },
    ]);

    // Neither invocation queued in promptQueue, nor produced a `user_prompt`
    // event, nor sent anything to the target session's SDK query handle.
    expect(readQueuedPrompts(t.db)).toHaveLength(0);
    expect(messages.some((m) => m.type === 'prompt_queued')).toBe(false);
    const targetEvents = target.buffer.replayAfter(0).events.map((e) => e.event);
    expect(targetEvents.some((e) => e.kind === 'user_prompt')).toBe(false);
    expect(targetEvents.filter((e) => e.kind === 'command_output')).toHaveLength(2);
    expect(receivedSdkPrompts).toHaveLength(1); // Only the blocker's initial turn.
  });

  it('returns bad_message for unknown local_command names and surfaces handler errors as error notices', async () => {
    t.context.localCommands.register({
      name: 'boom',
      description: 'Throws',
      agents: ['claude'],
      handler: () => {
        throw new Error('simulated failure');
      },
    });

    const target = (await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'target',
    })) as StructuredLikeSession;

    const { ws, messages } = await openWs();
    ws.send(JSON.stringify({ type: 'attach', sessionId: target.id }));
    await waitFor(() => messages.some((m) => m.type === 'attached'));

    ws.send(JSON.stringify({ type: 'local_command', sessionId: target.id, name: 'unknown', args: '' }));
    await waitFor(() => messages.some((m) => m.type === 'error' && m.code === 'bad_message'));

    ws.send(JSON.stringify({ type: 'local_command', sessionId: target.id, name: 'boom', args: '' }));
    await waitFor(() =>
      messages.some(
        (m) =>
          m.type === 'agent_event' &&
          m.event.kind === 'notice' &&
          m.event.level === 'error' &&
          m.event.text.includes('/boom failed: simulated failure'),
      ),
    );
  });

  it('executes cleanly in standalone registry tests without touching any model', async () => {
    const registry = createServerLocalCommandRegistry();
    registry.register({
      name: 'ping',
      description: 'Pong',
      agents: ['*'],
      handler: (ctx) => ({ kind: 'command_output', text: `pong ${ctx.args}` }),
    });
    expect(registry.matchPromptText('/ping hi', 'pi')).toMatchObject({
      invokedAs: 'ping',
      args: 'hi',
    });
    expect(registry.matchPromptText('hello /ping', 'pi')).toBeNull();
  });
});
