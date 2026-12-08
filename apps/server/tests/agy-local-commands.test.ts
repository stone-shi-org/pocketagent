import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  PROTOCOL_VERSION,
  isNoContextSlashCommand,
  TERMINAL_ONLY_COMMANDS_BY_AGENT,
  type AgentCommandsResponse,
  type AgentEvent,
  type ServerMessage,
  type SlashCommandInfo,
} from '@pocketagent/protocol';
import { readQueuedPrompts } from '../src/db/index.js';
import { AgySession, type AgySessionSpec } from '../src/sessions/agy-session.js';
import { createServerLocalCommandRegistry } from '../src/sessions/local-commands.js';
import type { StructuredLikeSession } from '../src/sessions/manager.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-agy.mjs',
);

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeSpec(
  cwd: string,
  envOverrides: Record<string, string> = {},
  overrides: Partial<AgySessionSpec> = {},
): AgySessionSpec {
  return {
    id: 'sess_agy_pa237',
    title: 'agy · project',
    agent: 'agy',
    agentDisplayName: 'Antigravity',
    cwd,
    env: { ...(process.env as Record<string, string>), ...envOverrides },
    workspaceLabel: 'project',
    eventBufferBytes: 1024 * 1024,
    createdAt: Date.now(),
    executablePath: FIXTURE,
    ...overrides,
  };
}

function collect(session: AgySession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.on('event', (_seq, event) => events.push(event));
  return events;
}

describe('PA-237 agy PocketAgent-handled local slash commands', () => {
  let session: AgySession | null = null;
  let testApp: TestApp | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (session) {
      const active = session;
      session = null;
      active.terminate();
      // Wait for the fake-agy child to finish processing `session/close`
      // (which appends to `AGY_FIXTURE_RPC_LOG`) and exit before deleting
      // tempDirs, otherwise `fs.rmSync` can race that write and throw ENOTEMPTY.
      await waitFor(() => (active as unknown as { child: unknown }).child === null, {
        timeout: 5000,
      }).catch(() => {});
    }
    if (testApp) {
      await testApp.cleanup();
      testApp = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('augments agy ACP commands with /model, /mode, /resume (source: pocketagent), lets ACP entries win on collision, and leaves terminal-only empty', async () => {
    const cwd = makeTempDir('pa237-aug-');
    tempDirs.push(cwd);

    session = new AgySession(makeSpec(cwd));
    const events = collect(session);
    const registry = createServerLocalCommandRegistry();
    await session.start();
    await waitFor(() => events.some((e) => e.kind === 'commands_available'));

    const rawCmdEvent = events.find((e) => e.kind === 'commands_available');
    expect(rawCmdEvent?.kind).toBe('commands_available');
    const acpCommands =
      rawCmdEvent && rawCmdEvent.kind === 'commands_available' ? rawCmdEvent.commands : [];

    const augmented = registry.augmentCommands(acpCommands, 'agy', session);

    for (const name of ['model', 'mode', 'resume']) {
      expect(augmented.filter((c) => c.name === name)).toHaveLength(1);
      expect(augmented.find((c) => c.name === name)).toMatchObject({
        name,
        source: 'pocketagent',
      });
      // Passive note context is never appended to local commands (including with arguments)
      expect(isNoContextSlashCommand(`/${name}`)).toBe(true);
      expect(isNoContextSlashCommand(`/${name} arg`)).toBe(true);
    }
    expect(isNoContextSlashCommand('/artifact plan.md')).toBe(true);

    // ACP commands remain intact alongside PocketAgent-handled commands
    for (const acpName of ['goal', 'compact', 'plan']) {
      expect(augmented.find((c) => c.name === acpName)).toMatchObject({
        name: acpName,
        source: 'builtin',
      });
    }

    // No agy TUI commands are verified unreachable over ACP, so terminal-only stays empty
    expect(TERMINAL_ONLY_COMMANDS_BY_AGENT.agy).toEqual([]);
    expect(augmented.some((c) => c.availability === 'terminal-only')).toBe(false);

    // Name collision: agy's own ACP entry wins its slot and metadata with zero duplicates
    const colliding: SlashCommandInfo[] = [
      { name: 'goal', description: 'Run until finished', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'model', description: 'ACP native model picker', argumentHint: '<id>', aliases: [], source: 'builtin' },
      { name: 'plan', description: 'Plan carefully', argumentHint: '', aliases: [], source: 'builtin' },
    ];
    const mergedColliding = registry.augmentCommands(colliding, 'agy', session);
    expect(mergedColliding.filter((c) => c.name === 'model')).toHaveLength(1);
    const goalIdx = mergedColliding.findIndex((c) => c.name === 'goal');
    const modelIdx = mergedColliding.findIndex((c) => c.name === 'model');
    const planIdx = mergedColliding.findIndex((c) => c.name === 'plan');
    expect(modelIdx).toBeGreaterThan(goalIdx);
    expect(modelIdx).toBeLessThan(planIdx);
    expect(mergedColliding[modelIdx]).toMatchObject({
      name: 'model',
      description: 'ACP native model picker',
      argumentHint: '<id>',
      source: 'pocketagent',
    });
  });

  it('executes /model, /mode (respecting PA-184 disclosure), and /resume via ACP/local handlers without calling session/prompt', async () => {
    const cwd = makeTempDir('pa237-exec-');
    const logDir = makeTempDir('pa237-logs-');
    tempDirs.push(cwd, logDir);
    const rpcLog = path.join(logDir, 'rpc.jsonl');
    const promptLog = path.join(logDir, 'prompts.jsonl');

    session = new AgySession(
      makeSpec(cwd, {
        AGY_FIXTURE_RPC_LOG: rpcLog,
        AGY_FIXTURE_PROMPT_LOG: promptLog,
      }),
    );
    const events = collect(session);
    const registry = createServerLocalCommandRegistry();
    await session.start();
    await waitFor(() => events.some((e) => e.kind === 'models_available'));
    await waitFor(() => events.some((e) => e.kind === 'modes_available'));

    // Bare /model lists available ACP models
    const listModels = await registry.execute(session, 'model', '');
    expect(listModels).toEqual({ handled: true, command: 'model' });
    const listModelsOutput = events.filter((e) => e.kind === 'command_output').at(-1);
    expect(listModelsOutput?.kind === 'command_output' && listModelsOutput.text).toContain('gemini-flash-next');
    expect(listModelsOutput?.kind === 'command_output' && listModelsOutput.text).toContain('claude-sonnet-4-6');

    // /model <id> calls ACP session/set_model and emits model_changed
    const switchModel = await registry.execute(session, 'model', 'gemini-flash-next');
    expect(switchModel).toEqual({ handled: true, command: 'model' });
    expect(session.currentModel).toBe('gemini-flash-next');
    expect(events.some((e) => e.kind === 'model_changed' && e.model === 'gemini-flash-next')).toBe(true);

    // Bare /mode lists available modes with PA-184 auto-approve annotations
    const listModes = await registry.execute(session, 'mode', '');
    expect(listModes).toEqual({ handled: true, command: 'mode' });
    const listModesOutput = events.filter((e) => e.kind === 'command_output').at(-1);
    expect(listModesOutput?.kind === 'command_output' && listModesOutput.text).toContain('`default`');
    expect(listModesOutput?.kind === 'command_output' && listModesOutput.text).toContain('`auto`');
    expect(listModesOutput?.kind === 'command_output' && listModesOutput.text).toContain('auto-approves');

    // /mode plan switches cleanly without latching auto-approval
    const switchPlan = await registry.execute(session, 'mode', 'plan');
    expect(switchPlan).toEqual({ handled: true, command: 'mode' });
    expect(session.currentMode).toBe('plan');
    expect(session.everAutoApprovedByMode).toBe(false);

    // /mode auto switches, latches PA-184 everAutoApprovedByMode, and includes disclosure
    const switchAuto = await registry.execute(session, 'mode', 'auto');
    expect(switchAuto).toEqual({ handled: true, command: 'mode' });
    expect(session.currentMode).toBe('auto');
    expect(session.autoApprovedByMode).toBe(true);
    expect(session.everAutoApprovedByMode).toBe(true);
    const autoOutput = events.filter((e) => e.kind === 'command_output').at(-1);
    expect(autoOutput?.kind === 'command_output' && autoOutput.text).toContain('Auto-approval disclosure');

    // Unknown mode returns clear error output without failing or sending prompt
    const badMode = await registry.execute(session, 'mode', 'nonexistent');
    expect(badMode).toEqual({ handled: true, command: 'mode' });
    const badModeOutput = events.filter((e) => e.kind === 'command_output').at(-1);
    expect(badModeOutput?.kind === 'command_output' && badModeOutput.text).toContain('Unknown agy mode: nonexistent');

    // /resume returns fallback guidance without touching ACP prompt
    const resumeRes = await registry.execute(session, 'resume', 'sprint');
    expect(resumeRes).toEqual({ handled: true, command: 'resume' });
    const resumeOutput = events.filter((e) => e.kind === 'command_output').at(-1);
    expect(resumeOutput?.kind === 'command_output' && resumeOutput.text).toContain('session picker');

    // Verify ACP RPC log saw set_model + set_mode, and prompt log was NEVER touched
    const rpcEntries = fs
      .readFileSync(rpcLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; modelId?: string; modeId?: string });
    expect(rpcEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'session/set_model', modelId: 'gemini-flash-next' }),
        expect.objectContaining({ method: 'session/set_mode', modeId: 'plan' }),
        expect.objectContaining({ method: 'session/set_mode', modeId: 'auto' }),
      ]),
    );
    expect(fs.existsSync(promptLog)).toBe(false);
    expect(events.some((e) => e.kind === 'user_prompt')).toBe(false);
  });

  it('intercepts /model and /mode over WS (local_command and fallback prompt) while forwarding ACP /goal to agy, and caches augmented commands', async () => {
    const logDir = makeTempDir('pa237-ws-logs-');
    tempDirs.push(logDir);
    const promptLog = path.join(logDir, 'prompts.jsonl');

    const prevPromptLog = process.env.AGY_FIXTURE_PROMPT_LOG;
    process.env.AGY_FIXTURE_PROMPT_LOG = promptLog;
    try {
      testApp = await createTestApp({ POCKETAGENT_AGY_BIN: FIXTURE });
      const created = await testApp.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: authHeaders(testApp.cookie),
        payload: {
          agent: 'agy',
          cwd: testApp.projectDir,
          cols: 80,
          rows: 24,
          transport: 'structured',
          title: 'agy-local-ws',
        },
      });
      expect(created.statusCode).toBe(201);
      const sessionId = created.json().id as string;
      const liveSession = testApp.context.sessions.getOrThrow(sessionId) as StructuredLikeSession;

      await waitFor(() =>
        liveSession.buffer.replayAfter(0).events.some((e) => e.event.kind === 'commands_available'),
      );

      // Session stream commands_available is already augmented by SessionManager.wire
      const cmdEvent = liveSession.buffer
        .replayAfter(0)
        .events.map((e) => e.event)
        .find((e) => e.kind === 'commands_available');
      expect(cmdEvent?.kind).toBe('commands_available');
      const liveCommands = cmdEvent && cmdEvent.kind === 'commands_available' ? cmdEvent.commands : [];
      for (const name of ['model', 'mode', 'resume']) {
        expect(liveCommands.find((c) => c.name === name)).toMatchObject({
          name,
          source: 'pocketagent',
        });
      }
      expect(liveCommands.find((c) => c.name === 'goal')).toMatchObject({
        name: 'goal',
        source: 'builtin',
      });

      // Open WS and verify local_command + fallback prompt intercept
      const addr = await testApp.app.listen({ host: '127.0.0.1', port: 0 });
      const port = Number(new URL(addr).port);
      const messages: ServerMessage[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?v=${PROTOCOL_VERSION}`, {
        headers: { cookie: testApp.cookie },
      });
      ws.on('message', (data) => {
        messages.push(JSON.parse(data.toString()) as ServerMessage);
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      try {
        ws.send(JSON.stringify({ type: 'attach', sessionId }));
        await waitFor(() => messages.some((m) => m.type === 'attached'));

        // 1. Dedicated local_command frame for /model
        ws.send(JSON.stringify({ type: 'local_command', sessionId, name: 'model', args: 'claude-sonnet-4-6' }));
        await waitFor(() =>
          messages.some(
            (m) =>
              m.type === 'agent_event' &&
              m.event.kind === 'command_output' &&
              m.event.text.includes('claude-sonnet-4-6'),
          ),
        );

        // 2. Fallback prompt frame for /mode plan is intercepted BEFORE promptQueue.submit
        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: '/mode plan' }));
        await waitFor(() =>
          messages.some(
            (m) =>
              m.type === 'agent_event' &&
              m.event.kind === 'command_output' &&
              m.event.text.includes('Agent mode switched to `plan`'),
          ),
        );

        // Neither local invocation queued or reached agy's session/prompt
        expect(readQueuedPrompts(testApp.db)).toHaveLength(0);
        expect(fs.existsSync(promptLog)).toBe(false);
        expect(
          liveSession.buffer
            .replayAfter(0)
            .events.some((e) => e.event.kind === 'user_prompt'),
        ).toBe(false);

        // 3. ACP command /goal passes straight through to agy session/prompt
        ws.send(JSON.stringify({ type: 'prompt', sessionId, text: '/goal verify pass-through' }));
        await waitFor(() => fs.existsSync(promptLog));
        const prompts = fs
          .readFileSync(promptLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { text: string });
        expect(prompts).toEqual([expect.objectContaining({ text: '/goal verify pass-through' })]);
      } finally {
        ws.close();
      }

      // End session and confirm GET /api/agents/agy/commands serves the cached augmented list
      const del = await testApp.app.inject({
        method: 'DELETE',
        url: `/api/sessions/${sessionId}`,
        headers: authHeaders(testApp.cookie),
      });
      expect(del.statusCode).toBe(200);

      const cachedRes = await testApp.app.inject({
        method: 'GET',
        url: `/api/agents/agy/commands?cwd=${encodeURIComponent(testApp.projectDir)}`,
        headers: authHeaders(testApp.cookie),
      });
      expect(cachedRes.statusCode).toBe(200);
      const cached = cachedRes.json() as AgentCommandsResponse;
      expect(cached.agentId).toBe('agy');
      expect(cached.exactCwd).toBe(true);
      expect(cached.commands).toEqual(liveCommands);
    } finally {
      if (prevPromptLog === undefined) delete process.env.AGY_FIXTURE_PROMPT_LOG;
      else process.env.AGY_FIXTURE_PROMPT_LOG = prevPromptLog;
    }
  });
});
