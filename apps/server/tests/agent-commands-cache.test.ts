import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCommandsResponse, SlashCommandInfo } from '@pocketagent/protocol';
import {
  readAgentCommandsCache,
  writeAgentCommandsCache,
} from '../src/db/index.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

let mockedClaudeCommandsByCwd: Record<string, unknown[]> = {};
const queryCalls: unknown[] = [];

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (arg: { prompt: AsyncIterable<unknown>; options?: { cwd?: string } }) => {
    queryCalls.push(arg);
    const cwd = arg.options?.cwd ?? '';
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'sess_pa231' };
        for await (const _msg of arg.prompt) {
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
      supportedCommands: async () => mockedClaudeCommandsByCwd[cwd] ?? [],
      setModel: async () => {},
      applyFlagSettings: async () => {},
    };
  },
}));

describe('PA-231: cached agent slash commands', () => {
  let t: TestApp;
  let sentinelDir: string;
  let sentinelBin: string;
  let sentinelMarker: string;

  beforeEach(async () => {
    mockedClaudeCommandsByCwd = {};
    queryCalls.length = 0;

    sentinelDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa231-sentinel-')));
    sentinelMarker = path.join(sentinelDir, 'spawned');
    sentinelBin = path.join(sentinelDir, 'sentinel-cli');
    fs.writeFileSync(
      sentinelBin,
      `#!/bin/sh\necho spawned >> "${sentinelMarker}"\nexit 0\n`,
      { mode: 0o755 },
    );

    t = await createTestApp({
      POCKETAGENT_CLAUDE_BIN: sentinelBin,
      POCKETAGENT_AGY_BIN: sentinelBin,
      POCKETAGENT_OPENCODE_BIN: sentinelBin,
      POCKETAGENT_CODEX_BIN: sentinelBin,
      POCKETAGENT_PI_BIN: sentinelBin,
    });
  });

  afterEach(async () => {
    await t.cleanup();
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  });

  it('records commands_available from a live Claude session and serves the exact same list after it finishes', async () => {
    const repoA = t.projectDir;
    mockedClaudeCommandsByCwd[repoA] = [
      { name: 'clear', description: 'Clear history', argumentHint: '', aliases: [] },
      { name: 'compact', description: 'Compact context', argumentHint: '[focus]', aliases: [] },
      { name: 'deploy-a', description: 'Project command in repo A', argumentHint: '<env>', aliases: [] },
      { name: 'my-plugin:lint', description: 'Plugin linter', argumentHint: '', aliases: [] },
      {
        name: 'add-dir',
        description: 'Interactive directory picker',
        argumentHint: '',
        aliases: [],
        availability: 'terminal-only',
        availabilityReason: 'Interactive dialog',
      },
    ];

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'claude', cwd: repoA, cols: 80, rows: 24, transport: 'structured' },
    });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().id as string;

    const session = t.context.sessions.getOrThrow(sessionId);
    if (session.transport !== 'structured') throw new Error('expected structured session');

    await waitFor(() =>
      session.buffer.replayAfter(0).events.some((e) => e.event.kind === 'commands_available'),
    );
    const liveEvent = session.buffer
      .replayAfter(0)
      .events.map((e) => e.event)
      .find((e) => e.kind === 'commands_available');
    expect(liveEvent?.kind).toBe('commands_available');
    const liveCommands = liveEvent && liveEvent.kind === 'commands_available' ? liveEvent.commands : [];
    expect(liveCommands.length).toBeGreaterThanOrEqual(5);
    expect(liveCommands.map((c) => c.name)).toEqual(
      expect.arrayContaining(['clear', 'compact', 'deploy-a', 'my-plugin:lint', 'add-dir']),
    );

    // Finish the session so no live Claude session remains.
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${sessionId}`,
      headers: authHeaders(t.cookie),
    });
    expect(del.statusCode).toBe(200);

    // Finished Claude chat queries the read-only endpoint and gets the exact same list.
    const queryCountBeforeGet = queryCalls.length;
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/agents/claude/commands?cwd=${encodeURIComponent(repoA)}`,
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentCommandsResponse;
    expect(body.agentId).toBe('claude');
    expect(body.cwd).toBe(repoA);
    expect(body.exactCwd).toBe(true);
    expect(typeof body.updatedAt).toBe('number');
    expect(body.commands).toEqual(liveCommands);

    // Neither the CLI binary nor the SDK query was invoked by the GET route.
    expect(queryCalls.length).toBe(queryCountBeforeGet);
    expect(fs.existsSync(sentinelMarker)).toBe(false);
  });

  it('keeps cached command lists isolated per cwd and falls back to the latest entry for unseen cwds', async () => {
    const repoA = t.projectDir;
    const repoB = path.join(t.workspaceRoot, 'project-b');
    const repoC = path.join(t.workspaceRoot, 'project-c');
    fs.mkdirSync(repoB);
    fs.mkdirSync(repoC);

    const commandsA: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'deploy-a', description: 'Deploy A', argumentHint: '', aliases: [], source: 'custom' },
    ];
    const commandsB: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'deploy-b', description: 'Deploy B', argumentHint: '', aliases: [], source: 'custom' },
    ];

    writeAgentCommandsCache(t.db, 'claude', repoA, JSON.stringify(commandsA), 1000);
    writeAgentCommandsCache(t.db, 'claude', repoB, JSON.stringify(commandsB), 2000);

    const expectedA = t.context.localCommands.augmentCommands(commandsA, 'claude');
    const expectedB = t.context.localCommands.augmentCommands(commandsB, 'claude');

    // Exact match for repo A (not overwritten by repo B)
    const resA = await t.app.inject({
      method: 'GET',
      url: `/api/agents/claude/commands?cwd=${encodeURIComponent(repoA)}`,
      headers: authHeaders(t.cookie),
    });
    expect(resA.statusCode).toBe(200);
    expect(resA.json()).toMatchObject({
      agentId: 'claude',
      cwd: repoA,
      exactCwd: true,
      updatedAt: 1000,
      commands: expectedA,
    });

    // Exact match for repo B
    const resB = await t.app.inject({
      method: 'GET',
      url: `/api/agents/claude/commands?cwd=${encodeURIComponent(repoB)}`,
      headers: authHeaders(t.cookie),
    });
    expect(resB.statusCode).toBe(200);
    expect(resB.json()).toMatchObject({
      agentId: 'claude',
      cwd: repoB,
      exactCwd: true,
      updatedAt: 2000,
      commands: expectedB,
    });

    // Unseen repo C falls back to the most recently updated entry (repo B), with exactCwd: false
    const resC = await t.app.inject({
      method: 'GET',
      url: `/api/agents/claude/commands?cwd=${encodeURIComponent(repoC)}`,
      headers: authHeaders(t.cookie),
    });
    expect(resC.statusCode).toBe(200);
    expect(resC.json()).toMatchObject({
      agentId: 'claude',
      cwd: repoB,
      exactCwd: false,
      updatedAt: 2000,
      commands: expectedB,
    });

    // Omitting cwd also returns the latest entry with exactCwd: false
    const resNoCwd = await t.app.inject({
      method: 'GET',
      url: '/api/agents/claude/commands',
      headers: authHeaders(t.cookie),
    });
    expect(resNoCwd.statusCode).toBe(200);
    expect(resNoCwd.json()).toMatchObject({
      agentId: 'claude',
      cwd: repoB,
      exactCwd: false,
      updatedAt: 2000,
      commands: expectedB,
    });

    // A symlink inside the workspace resolves to the canonical cached cwd
    const symlinkA = path.join(t.workspaceRoot, 'project-a-link');
    fs.symlinkSync(repoA, symlinkA);
    const resLink = await t.app.inject({
      method: 'GET',
      url: `/api/agents/claude/commands?cwd=${encodeURIComponent(symlinkA)}`,
      headers: authHeaders(t.cookie),
    });
    expect(resLink.statusCode).toBe(200);
    expect(resLink.json()).toMatchObject({
      agentId: 'claude',
      cwd: repoA,
      exactCwd: true,
      commands: expectedA,
    });
  });

  it('never spawns any CLI subprocess on GET /api/agents/:id/commands (cache miss or hit)', async () => {
    const sample: SlashCommandInfo[] = [
      { name: 'help', description: 'Help', argumentHint: '', aliases: [], source: 'builtin' },
    ];

    for (const agentId of ['claude', 'agy', 'opencode', 'codex', 'pi']) {
      // Cache miss with and without cwd
      const miss = await t.app.inject({
        method: 'GET',
        url: `/api/agents/${agentId}/commands?cwd=${encodeURIComponent(t.projectDir)}`,
        headers: authHeaders(t.cookie),
      });
      expect(miss.statusCode).toBe(200);
      expect(miss.json()).toEqual({
        agentId,
        cwd: null,
        exactCwd: false,
        updatedAt: null,
        commands: [],
      });

      // Cache hit
      writeAgentCommandsCache(t.db, agentId, t.projectDir, JSON.stringify(sample), 5000);
      const hit = await t.app.inject({
        method: 'GET',
        url: `/api/agents/${agentId}/commands?cwd=${encodeURIComponent(t.projectDir)}`,
        headers: authHeaders(t.cookie),
      });
      expect(hit.statusCode).toBe(200);
      expect((hit.json() as AgentCommandsResponse).commands).toEqual(
        t.context.localCommands.augmentCommands(sample, agentId),
      );
    }

    expect(queryCalls).toHaveLength(0);
    expect(fs.existsSync(sentinelMarker)).toBe(false);
  });

  it('uses REPLACE semantics on cache write and degrades gracefully on malformed JSON', async () => {
    const initial: SlashCommandInfo[] = [
      { name: 'old', description: 'Old', argumentHint: '', aliases: [], source: 'custom' },
    ];
    writeAgentCommandsCache(t.db, 'opencode', t.projectDir, JSON.stringify(initial), 100);
    expect(readAgentCommandsCache(t.db, 'opencode', t.projectDir)?.exactCwd).toBe(true);

    // Overwriting with an empty list replaces the old commands rather than merging
    writeAgentCommandsCache(t.db, 'opencode', t.projectDir, JSON.stringify([]), 200);
    const resEmpty = await t.app.inject({
      method: 'GET',
      url: `/api/agents/opencode/commands?cwd=${encodeURIComponent(t.projectDir)}`,
      headers: authHeaders(t.cookie),
    });
    expect(resEmpty.statusCode).toBe(200);
    const expectedEmptyAugmented = t.context.localCommands.augmentCommands([], 'opencode');
    expect(resEmpty.json()).toMatchObject({
      agentId: 'opencode',
      cwd: t.projectDir,
      exactCwd: true,
      updatedAt: 200,
      commands: expectedEmptyAugmented,
    });
    expect(
      (resEmpty.json() as AgentCommandsResponse).commands.some((c) => c.name === 'old'),
    ).toBe(false);

    // Malformed JSON never breaks the read route with 500
    writeAgentCommandsCache(t.db, 'opencode', t.projectDir, '{not valid json', 300);
    const resCorrupt = await t.app.inject({
      method: 'GET',
      url: `/api/agents/opencode/commands?cwd=${encodeURIComponent(t.projectDir)}`,
      headers: authHeaders(t.cookie),
    });
    expect(resCorrupt.statusCode).toBe(200);
    expect((resCorrupt.json() as AgentCommandsResponse).commands).toEqual(expectedEmptyAugmented);
  });

  it('rejects unauthenticated requests with 401 and unknown agents with 404', async () => {
    const unauth = await t.app.inject({
      method: 'GET',
      url: '/api/agents/claude/commands',
    });
    expect(unauth.statusCode).toBe(401);

    const unknown = await t.app.inject({
      method: 'GET',
      url: '/api/agents/does-not-exist/commands',
      headers: authHeaders(t.cookie),
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('falls back to claude cached commands for a custom-claude variant until the variant has its own entry', async () => {
    const variantId = 'custom-claude:deepseek-test';
    t.context.agents.registerCustomProvider({
      id: variantId,
      name: 'DeepSeek Test',
      baseUrl: 'https://example.invalid/anthropic',
      apiKey: 'sk-test',
      defaultModel: 'deepseek-chat',
      smallModel: 'deepseek-chat',
      models: ['deepseek-chat'],
      allowUnattended: false,
    });

    const claudeCommands: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear', argumentHint: '', aliases: [], source: 'builtin' },
      { name: 'repo-cmd', description: 'Repo command', argumentHint: '', aliases: [], source: 'skill' },
    ];
    writeAgentCommandsCache(t.db, 'claude', t.projectDir, JSON.stringify(claudeCommands), 1000);

    // Before the variant has ever run, it inherits stock claude's exact-cwd cache
    const fallbackRes = await t.app.inject({
      method: 'GET',
      url: `/api/agents/${encodeURIComponent(variantId)}/commands?cwd=${encodeURIComponent(t.projectDir)}`,
      headers: authHeaders(t.cookie),
    });
    expect(fallbackRes.statusCode).toBe(200);
    expect(fallbackRes.json()).toEqual({
      agentId: variantId,
      cwd: t.projectDir,
      exactCwd: true,
      updatedAt: 1000,
      commands: t.context.localCommands.augmentCommands(claudeCommands, variantId),
    });

    // Once the variant has its own cached entry, it wins over stock claude
    const variantCommands: SlashCommandInfo[] = [
      { name: 'clear', description: 'Clear', argumentHint: '', aliases: [], source: 'builtin' },
    ];
    writeAgentCommandsCache(t.db, variantId, t.projectDir, JSON.stringify(variantCommands), 2000);
    const ownRes = await t.app.inject({
      method: 'GET',
      url: `/api/agents/${encodeURIComponent(variantId)}/commands?cwd=${encodeURIComponent(t.projectDir)}`,
      headers: authHeaders(t.cookie),
    });
    expect(ownRes.statusCode).toBe(200);
    expect(ownRes.json()).toEqual({
      agentId: variantId,
      cwd: t.projectDir,
      exactCwd: true,
      updatedAt: 2000,
      commands: t.context.localCommands.augmentCommands(variantCommands, variantId),
    });
  });
});
