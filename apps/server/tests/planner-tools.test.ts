import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@pocketagent/protocol';
import {
  MAX_SUBAGENT_SPAWN_DEPTH,
  MAX_SUBAGENT_SPAWNS_PER_TURN,
  PARALLEL_SAFE_TOOLS,
  PLANNER_TOOLS,
  TOOL_INTEGRATION_DISABLED,
  findPlannerTool,
  summarizeEvents,
  toOpenAiToolSpecs,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { SECRET_KEY_BYTES } from '../src/crypto/secret-box.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/** PA-121: several tools now return `{ content, isError }`; these tests
    are about the text. */
async function runText(
  tool: { execute: (deps: never, args: Record<string, unknown>) => Promise<string | { content: string }> },
  deps: unknown,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await tool.execute(deps as never, args);
  return typeof result === 'string' ? result : result.content;
}

/**
 * PA-6: the planner's tool catalog (read-only from phase 3, mutating from
 * phase 4), tested directly against a real `createTestApp()` context rather
 * than through a mocked LLM — the tool-calling *loop* itself (parsing
 * `tool_calls`, the approval pause/resume) is covered in
 * `planner-chats.test.ts` instead.
 */

/** PA-44: `start_subagent_session`/`get_subagent_status`'s `pocket_agent`
    branches delegate to `PlannerChatService`, which this file never
    constructs (it tests tools directly against real deps) — this stub
    stands in, and a test that actually cares about the pocket-agent path
    overrides it. Refusing rather than silently succeeding matches
    `TOOL_INTEGRATION_DISABLED`'s own "unconfigured is a normal, explicit
    default" shape below. */
const SUBAGENTS_UNAVAILABLE: PlannerToolDeps['subagents'] = {
  startPocketAgentChat: async () => {
    throw new Error('subagents stub not configured for this test');
  },
  pocketAgentChatStatus: async () => ({ status: 'gone', summary: 'subagents stub not configured for this test' }),
  pocketAgentEnabledTools: () => [],
  findLiveCodingSubagent: () => null,
  recordCodingSubagent: () => {},
  spawnsThisTurn: () => 0,
  recordSpawn: () => {},
};

/** PA-53: `send_telegram_message`'s default stub — no pairings, and a `send`
    that refuses, matching `TOOL_INTEGRATION_DISABLED`'s own "unconfigured is
    a normal, explicit default" shape. A test that cares about the Telegram
    path overrides it via `depsFor`'s `telegram` override. */
const TELEGRAM_UNAVAILABLE: PlannerToolDeps['telegram'] = {
  links: [],
  send: async () => ({ ok: false, error: 'telegram stub not configured for this test' }),
};

function depsFor(
  t: TestApp,
  workspaceId?: string | null,
  overrides?: Partial<
    Pick<
      PlannerToolDeps,
      | 'webSearch'
      | 'urlFetch'
      | 'fetchImpl'
      | 'now'
      | 'subagents'
      | 'spawnDepth'
      | 'telegram'
      | 'webhooks'
      | 'cron'
      | 'telegramBots'
      | 'docWorkspaces'
      | 'docWorkspaceId'
      | 'plannerChatId'
      | 'transcriptSearch'
    >
  >,
): PlannerToolDeps {
  const {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    conversations,
    agyTranscripts,
    piTranscripts,
    agents,
    db,
    config,
    customClaudeProviders,
    telegramBots,
    webhooks,
    cron,
    docWorkspaces,
    transcriptSearch,
  } = t.context;
  return {
    workspaces,
    plannerWorkspaces,
    docWorkspaces,
    transcriptSearch,
    sessions,
    resumingSessionFor: (id) => t.context.durableTurns.resumingSessionFor(id),
    worktrees,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    shell: t.context.config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    // Defaults to the seeded default planner workspace, like every other
    // tool call in this file implicitly runs "as" that agent — a caller
    // that cares about a different (or no) workspace passes it explicitly.
    workspaceId: workspaceId === undefined ? (t.context.plannerWorkspaces.getDefault()?.id ?? null) : workspaceId,
    webSearch: TOOL_INTEGRATION_DISABLED,
    urlFetch: TOOL_INTEGRATION_DISABLED,
    agents,
    subagents: SUBAGENTS_UNAVAILABLE,
    spawnDepth: 0,
    telegram: TELEGRAM_UNAVAILABLE,
    // PA-56: `createTestApp()` boots a real app, so `db`/`config`/
    // `customClaudeProviders`/`webhooks`/`cron`/`telegramBots` are all real,
    // wired services — the same ones `PlannerChatService.executeTool` would
    // hand a tool in production, not stubs.
    db,
    config,
    customClaudeProviders,
    telegramBots,
    webhooks,
    cron,
    ...overrides,
  };
}

describe('PLANNER_TOOLS catalog', () => {
  it('marks exactly the read/write tools read-only or not, matching PA-6 phases 3-5', () => {
    const readOnlyNames = PLANNER_TOOLS.filter((t) => t.readOnly).map((t) => t.name).sort();
    const mutatingNames = PLANNER_TOOLS.filter((t) => !t.readOnly).map((t) => t.name).sort();
    expect(readOnlyNames).toEqual(
      [
        // PA-178 / PA-277: read-only shared-browser tools.
        'browser_endpoint',
        'browser_list_tabs',
        'browser_screenshot',
        'browser_snapshot',
        'browser_switch_tab',
        'request_browser_help',
        // PA-278 / PA-279: read-only desktop control tools.
        'desktop_list_windows',
        'desktop_screenshot',
        'desktop_ui_find',
        'desktop_ui_tree',
        'check_back_in',
        'doc_read',
        // PA-331: deterministic Knowledge Studio feed scout tool (outbound read + derived seen cache).
        'fetch_vault_feeds',
        'find_files',
        'get_backlinks',
        // PA-329: read-only Knowledge Studio vault health & learning progress tools.
        'get_learning_progress',
        'get_vault_health',
        // Browser Context & Audio Bridge: read-only CoderPad & live audio tools.
        'get_coderpad_snapshot',
        'get_current_time',
        'get_epic_ledger',
        'get_live_audio_transcript',
        'get_review_loop',
        'get_subagent_status',
        'grep_files',
        'list_dir',
        'list_mcp_tools',
        'list_note_annotations',
        'list_open_tabs',
        'list_sessions',
        'list_skills',
        'list_subagents',
        'list_telegram_links',
        'list_workspaces',
        'memory_search',
        'query_tasks',
        'read_file',
        'read_open_tab',
        'read_session_output',
        'read_settings',
        // PA-297 / PA-298: read-only sticker, holiday, planner layout, and ink page rendering tools.
        'get_planner_layout',
        'list_holidays',
        'render_ink_page',
        'search_stickers',
        'search_documents',
        'search_transcripts',
        'sheet_check',
        'sheet_find',
        'sheet_info',
        'sheet_read',
        'url_fetch',
        'use_skill',
        'web_search',
      ].sort(),
    );
    expect(mutatingNames).toEqual(
      [
        // PA-297 / PA-299: mutating ink notebook sticker/text-box/generation tools & general image generation/editing.
        'add_notebook_text_box',
        'edit_image',
        'generate_image',
        'generate_sticker',
        'place_stickers',
        'bash',
        'browser_click',
        'browser_navigate',
        'browser_type',
        'call_mcp_tool',
        'create_doc',
        'create_note_annotation',
        'create_sheet',
        'create_webhook',
        'delete_file',
        'delete_worktree',
        'desktop_click',
        'desktop_focus_window',
        'desktop_key',
        'desktop_move',
        'desktop_scroll',
        'desktop_type',
        'desktop_ui_invoke',
        'doc_edit',
        'edit_file',
        'exec_command',
        'export_pdf',
        'memory_save',
        'mkdir',
        'rename_file',
        'rmdir',
        'send_instruction',
        'send_telegram_message',
        'sheet_edit',
        'start_subagent_session',
        'stop_subagent',
        'update_cron_job',
        'update_custom_claude_provider',
        'update_epic_ledger',
        'update_settings',
        'update_telegram_bot',
        'update_webhook',
        'write_file',
        'write_skill',
      ].sort(),
    );
  });

  it('toOpenAiToolSpecs shapes each tool as an OpenAI function spec', () => {
    const specs = toOpenAiToolSpecs(PLANNER_TOOLS) as {
      type: string;
      function: { name: string };
    }[];
    expect(specs.length).toBe(PLANNER_TOOLS.length);
    expect(specs.every((s) => s.type === 'function')).toBe(true);
    expect(specs.map((s) => s.function.name)).toEqual(PLANNER_TOOLS.map((t) => t.name));
  });

  it('findPlannerTool finds by name and returns undefined for unknown names', () => {
    expect(findPlannerTool('list_workspaces')?.name).toBe('list_workspaces');
    expect(findPlannerTool('delete_everything')).toBeUndefined();
  });
});

describe('summarizeEvents', () => {
  it('renders each handled event kind and skips the rest', () => {
    const events: AgentEvent[] = [
      { kind: 'user_prompt', id: '1', text: 'plan my day' },
      { kind: 'text', id: '2', text: 'Sure, here is a plan.' },
      {
        kind: 'tool_use',
        id: '3',
        name: 'Read',
        input: {},
        summary: 'Read notes.txt',
        filePath: '/tmp/notes.txt',
      },
      { kind: 'tool_result', id: '4', toolUseId: '3', content: 'file contents', truncated: false, isError: false },
      { kind: 'tool_result', id: '5', toolUseId: '3', content: '', truncated: false, isError: false },
      { kind: 'notice', level: 'warn', text: 'heads up' },
      { kind: 'text_delta', id: '6', text: 'ignored partial' },
    ] as AgentEvent[];

    const summary = summarizeEvents(events);
    expect(summary).toContain('[user] plan my day');
    expect(summary).toContain('[assistant] Sure, here is a plan.');
    expect(summary).toContain('[tool call] Read notes.txt');
    expect(summary).toContain('[tool result] file contents');
    expect(summary).toContain('[warn] heads up');
    expect(summary).not.toContain('ignored partial');
    // The empty-content tool_result produced no line.
    expect(summary.match(/\[tool result\]/g)).toHaveLength(1);
  });

  it('says so when there is nothing renderable', () => {
    expect(summarizeEvents([])).toMatch(/no transcript content/);
  });
});

describe('planner tools against a real app context', () => {
  let t: TestApp;

  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('list_workspaces returns the added project workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('list_workspaces')!;
    const result = JSON.parse(await tool.execute(depsFor(t), {}));
    // `createTestApp` registers `t.workspaceRoot` itself as the workspace
    // root; `t.projectDir` is a plain subdirectory inside it, not a second
    // registered workspace — see `WorkspaceRegistry.list()`.
    expect(result).toEqual([
      { path: t.workspaceRoot, name: path.basename(t.workspaceRoot), isGitRepo: false },
    ]);
  });

  it('get_current_time reports the injected clock, host timezone, and a matching offset/local string', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('get_current_time')!;
    const fixedNow = new Date('2026-09-07T12:34:56.000Z');
    const result = JSON.parse(
      await tool.execute(depsFor(t, undefined, { now: () => fixedNow }), {}),
    ) as { iso: string; epochMs: number; timeZone: string; utcOffset: string; local: string };

    expect(result.iso).toBe(fixedNow.toISOString());
    expect(result.epochMs).toBe(fixedNow.getTime());
    // The host's real configured zone, not a fixed value — asserted against
    // Intl directly so this test passes under any TZ the CI host happens to
    // run with.
    expect(result.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(result.utcOffset).toMatch(/^[+-]\d{2}:\d{2}$/);
    expect(typeof result.local).toBe('string');
    expect(result.local.length).toBeGreaterThan(0);
  });

  it('get_current_time defaults to the real wall clock when no now() is injected', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('get_current_time')!;
    const before = Date.now();
    const result = JSON.parse(await tool.execute(depsFor(t), {})) as { epochMs: number };
    const after = Date.now();
    expect(result.epochMs).toBeGreaterThanOrEqual(before);
    expect(result.epochMs).toBeLessThanOrEqual(after);
  });

  it('list_sessions lists a real running session', async () => {
    t = await createTestApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: t.projectDir },
    });
    const sessionId = created.json().id as string;

    const tool = findPlannerTool('list_sessions')!;
    const result = JSON.parse(await tool.execute(depsFor(t), {}));
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: sessionId, agent: 'shell', cwd: t.projectDir });
  });

  it('read_session_output reports an unknown id plainly rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('read_session_output')!;
    const result = await tool.execute(depsFor(t), { sessionId: 'does-not-exist' });
    expect(result).toMatch(/No session found/);
  });

  it('read_session_output reads live terminal session output and strips ANSI', async () => {
    t = await createTestApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: t.projectDir },
    });
    const sessionId = created.json().id as string;
    const session = t.context.sessions.get(sessionId)!;
    session.buffer.clear();
    session.buffer.append('running \x1b[32mtests\x1b[0m\nall passed');

    const tool = findPlannerTool('read_session_output')!;
    const result = await tool.execute(depsFor(t), { sessionId });
    expect(result).toBe('running tests\nall passed');
  });

  it('read_session_output reports (no terminal output yet) when a live terminal buffer is empty', async () => {
    t = await createTestApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: t.projectDir },
    });
    const sessionId = created.json().id as string;
    const session = t.context.sessions.get(sessionId)!;
    session.buffer.clear();

    const tool = findPlannerTool('read_session_output')!;
    const result = await tool.execute(depsFor(t), { sessionId });
    expect(result).toBe('(no terminal output yet)');
  });

  it('read_session_output reads live structured session events from memory buffer', async () => {
    t = await createTestApp();
    // Insert a dummy session record in db and create a structured session in live map
    const sessionId = 'live-structured-session';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Test Chat', 'agy', 'agy', ?, 'running', 'structured', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    // Create a mock structured session and register it in live map
    const { EventBuffer } = await import('../src/terminal/event-buffer.js');
    const buffer = new EventBuffer(1024 * 1024);
    buffer.append({ kind: 'user_prompt', id: '1', text: 'help me refactor this code' });
    buffer.append({ kind: 'text', id: '2', text: 'I am refactoring the function now.' });

    (t.context.sessions as unknown as { live: Map<string, unknown> }).live.set(sessionId, {
      id: sessionId,
      status: 'running',
      pid: null,
      cols: 80,
      rows: 24,
      exitCode: null,
      exitSignal: null,
      startedAt: Date.now(),
      endedAt: null,
      lastActivityAt: Date.now(),
      externalId: null,
      agentSessionId: null,
      transport: 'structured',
      spec: { agent: 'agy', cwd: t.projectDir, createdAt: Date.now(), title: 'Test Chat' },
      buffer,
      isAlive: () => false,
      terminate: () => {},
      dispose: () => {},
    });

    const tool = findPlannerTool('read_session_output')!;
    const result = await tool.execute(depsFor(t), { sessionId });
    expect(result).toContain('[user] help me refactor this code');
    expect(result).toContain('[assistant] I am refactoring the function now.');
  });

  it('read_session_output combines prior transcript and live buffered events for a resumed structured session', async () => {
    const brainDir = path.join(t?.workspaceRoot ?? '/tmp', 'fake-brain');
    await fs.mkdir(path.join(brainDir, 'convo-prior', '.system_generated', 'logs'), { recursive: true });
    await fs.writeFile(
      path.join(brainDir, 'convo-prior', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-08-22T18:26:34Z',
        content: '<USER_REQUEST>\ninitial request\n</USER_REQUEST>',
      }) + '\n',
    );

    const { AgyTranscriptStore } = await import('../src/conversations/agy.js');
    t = await createTestApp({}, undefined, new AgyTranscriptStore({ brainDir }));

    const sessionId = 'resumed-structured-session';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Resumed Chat', 'agy', 'agy', ?, 'running', 'structured', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    const { EventBuffer } = await import('../src/terminal/event-buffer.js');
    const buffer = new EventBuffer(1024 * 1024);
    buffer.append({ kind: 'user_prompt', id: 'live-1', text: 'follow up question' });
    buffer.append({ kind: 'text', id: 'live-2', text: 'follow up answer' });

    (t.context.sessions as unknown as { live: Map<string, unknown> }).live.set(sessionId, {
      id: sessionId,
      status: 'running',
      pid: null,
      cols: 80,
      rows: 24,
      exitCode: null,
      exitSignal: null,
      startedAt: Date.now(),
      endedAt: null,
      lastActivityAt: Date.now(),
      externalId: null,
      agentSessionId: null,
      transport: 'structured',
      spec: {
        agent: 'agy',
        cwd: t.projectDir,
        createdAt: Date.now(),
        title: 'Resumed Chat',
        resumeAgentSessionId: 'convo-prior',
      },
      buffer,
      isAlive: () => false,
      terminate: () => {},
      dispose: () => {},
    });

    const tool = findPlannerTool('read_session_output')!;
    const result = await tool.execute(depsFor(t), { sessionId });
    expect(result).toContain('[user] initial request');
    expect(result).toContain('[user] follow up question');
    expect(result).toContain('[assistant] follow up answer');
  });

  it('read_session_output reports no transcript for a finished terminal session', async () => {
    t = await createTestApp();
    const sessionId = 'finished-terminal-session';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Terminal Chat', 'shell', 'bash', ?, 'stopped', 'terminal', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    const tool = findPlannerTool('read_session_output')!;
    const result = await tool.execute(depsFor(t), { sessionId });
    expect(result).toMatch(/no readable transcript/);
  });

  it('read_session_output short-circuits repeated unchanged output on a tracked subagent', async () => {
    t = await createTestApp();
    const sessionId = 'tracked-subagent-session';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Subagent', 'shell', 'bash', ?, 'running', 'terminal', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    const tool = findPlannerTool('read_session_output')!;
    let calls = 0;
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        isTrackedSubagentSession: (id) => id === sessionId,
        checkSessionOutputTurn: (_id, _info) => {
          calls++;
          if (calls > 1) {
            return {
              shortCircuit: true,
              message: 'Session output unchanged since your last check 2.1s ago (running 8.3s, no new output). You are notified automatically when this finishes — end your turn now.',
            };
          }
          return { shortCircuit: false };
        },
      },
    });

    const baseInfo = deps.sessions.find(sessionId)!;
    vi.spyOn(deps.sessions, 'find').mockReturnValue({ ...baseInfo, busy: true });

    const res1 = await tool.execute(deps, { sessionId });
    expect(res1).toContain('no readable transcript yet');

    const res2 = await tool.execute(deps, { sessionId });
    expect(res2).toContain('Session output unchanged since your last check');
  });

  it('read_session_output does not short-circuit a completed (busy: false) tracked subagent', async () => {
    t = await createTestApp();
    const sessionId = 'completed-subagent-session';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Subagent', 'shell', 'bash', ?, 'exited', 'terminal', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    const tool = findPlannerTool('read_session_output')!;
    let checkCalls = 0;
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        isTrackedSubagentSession: (id) => id === sessionId,
        checkSessionOutputTurn: () => {
          checkCalls++;
          return { shortCircuit: true, message: 'should not be called' };
        },
      },
    });

    const res1 = await tool.execute(deps, { sessionId });
    expect(res1).toContain('no readable transcript yet');
    const res2 = await tool.execute(deps, { sessionId });
    expect(res2).toContain('no readable transcript yet');
    expect(checkCalls).toBe(0);
  });

  it('read_file reads a file inside an added project workspace', async () => {
    t = await createTestApp();
    const filePath = path.join(t.projectDir, 'notes.txt');
    await fs.writeFile(filePath, 'hello from the project');

    const tool = findPlannerTool('read_file')!;
    const result = await runText(tool, depsFor(t), { path: filePath });
    expect(result).toBe('hello from the project');
  });

  it('read_file reads a file inside the default planner workspace', async () => {
    t = await createTestApp();
    const defaultWorkspace = t.context.plannerWorkspaces.getDefault()!;
    const filePath = path.join(defaultWorkspace.path, 'skill.md');
    await fs.writeFile(filePath, '# a planner skill');

    const tool = findPlannerTool('read_file')!;
    const result = await runText(tool, depsFor(t), { path: filePath });
    expect(result).toBe('# a planner skill');
  });

  it('read_file refuses a path outside every project and planner workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('read_file')!;
    // PA-121: a refusal is an error result the model sees, not a throw.
    const result = await tool.execute(depsFor(t), { path: '/etc/hosts' });
    expect(result).toMatchObject({ isError: true, content: expect.stringMatching(/outside every project workspace/) });
  });

  it('read_file reports (without throwing) a directory is not a file', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('read_file')!;
    const result = await runText(tool, depsFor(t), { path: t.projectDir });
    expect(result).toMatch(/is not a file/);
  });

  // A 1×1 PNG. read_file returns a picture as an image for the model to look
  // at (a playwright-cli screenshot, say), sniffed by its bytes, not its name.
  const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );

  it('read_file returns an image file as an image, whatever its name', async () => {
    t = await createTestApp();
    const filePath = path.join(t.projectDir, 'shot.bin');
    await fs.writeFile(filePath, ONE_PIXEL_PNG);
    const result = await findPlannerTool('read_file')!.execute(depsFor(t), { path: filePath });
    expect(result).toMatchObject({
      content: expect.stringMatching(/image\/png, 1×1/),
      image: { mediaType: 'image/png', data: ONE_PIXEL_PNG.toString('base64') },
    });
    expect((result as { isError?: boolean }).isError).toBeFalsy();
  });

  it('read_file refuses an image over the size a model can be shown, and one whose header is broken', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('read_file')!;
    const big = path.join(t.projectDir, 'big.png');
    // A PNG signature and IHDR, then padding past MAX_IMAGE_BYTES.
    await fs.writeFile(big, Buffer.concat([ONE_PIXEL_PNG.subarray(0, 33), Buffer.alloc(5 * 1024 * 1024 + 1)]));
    expect(await tool.execute(depsFor(t), { path: big })).toMatchObject({
      isError: true,
      content: expect.stringMatching(/over the \d+-byte limit/),
    });
    const broken = path.join(t.projectDir, 'broken.png');
    await fs.writeFile(broken, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0]));
    const res = await tool.execute(depsFor(t), { path: broken });
    expect(res).toMatchObject({ isError: true, content: expect.stringMatching(/header could not be read/) });
    expect((res as { image?: unknown }).image).toBeUndefined();
  });

  it('read_file still refuses a non-image binary file', async () => {
    t = await createTestApp();
    const filePath = path.join(t.projectDir, 'blob.dat');
    await fs.writeFile(filePath, Buffer.from([1, 2, 0, 3, 4]));
    const res = await findPlannerTool('read_file')!.execute(depsFor(t), { path: filePath });
    expect(res).toMatchObject({ isError: true, content: expect.stringMatching(/binary file/) });
  });
});

// ---- PA-6, phase 4: mutating tools ------------------------------------------

describe('write_file', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('writes a new file inside an added project workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('write_file')!;
    const target = path.join(t.projectDir, 'plan.md');
    const result = await runText(tool, depsFor(t), { path: target, content: '# Plan' });
    expect(result).toMatch(/Wrote 6 characters/);
    expect(await fs.readFile(target, 'utf8')).toBe('# Plan');
  });

  it('writes into the default planner workspace', async () => {
    t = await createTestApp();
    const defaultWorkspace = t.context.plannerWorkspaces.getDefault()!;
    const target = path.join(defaultWorkspace.path, 'skill.md');
    const tool = findPlannerTool('write_file')!;
    await runText(tool, depsFor(t), { path: target, content: 'notes' });
    expect(await fs.readFile(target, 'utf8')).toBe('notes');
  });

  it('overwrites an existing file', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'existing.txt');
    await fs.writeFile(target, 'old');
    const tool = findPlannerTool('write_file')!;
    await runText(tool, depsFor(t), { path: target, content: 'new' });
    expect(await fs.readFile(target, 'utf8')).toBe('new');
  });

  it('refuses when the parent directory does not exist', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('write_file')!;
    const target = path.join(t.projectDir, 'missing-parent', 'file.txt');
    const result = await runText(tool, depsFor(t), { path: target, content: 'x' });
    expect(result).toMatch(/parent directory does not exist/);
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it('refuses a path outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('write_file')!;
    const result = await runText(tool, depsFor(t), { path: '/tmp/pa-outside-write.txt', content: 'x' });
    expect(result).toMatch(/outside every project workspace/);
  });

  it('refuses to overwrite a directory', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('write_file')!;
    const result = await runText(tool, depsFor(t), { path: t.projectDir, content: 'x' });
    expect(result).toMatch(/is a directory/);
  });
});

describe('mkdir', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('creates a directory inside a project workspace', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'sub');
    const tool = findPlannerTool('mkdir')!;
    const result = await runText(tool, depsFor(t), { path: target });
    expect(result).toMatch(/Created/);
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  it('creates missing intermediate directories', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'a', 'b', 'c');
    const tool = findPlannerTool('mkdir')!;
    await runText(tool, depsFor(t), { path: target });
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  it('refuses a target outside every workspace, without creating anything', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('mkdir')!;
    const result = await runText(tool, depsFor(t), { path: '/tmp/pa-outside-mkdir/nested' });
    expect(result).toMatch(/outside every project workspace/);
  });
});

describe('rmdir', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('removes an empty directory', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'empty');
    await fs.mkdir(target);
    const tool = findPlannerTool('rmdir')!;
    const result = await runText(tool, depsFor(t), { path: target });
    expect(result).toMatch(/Removed/);
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it('refuses a non-empty directory without recursive: true', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'full');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'file.txt'), 'x');
    const tool = findPlannerTool('rmdir')!;
    const result = await runText(tool, depsFor(t), { path: target });
    expect(result).toMatch(/not empty/);
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  it('removes a non-empty directory when recursive: true', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'full');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'file.txt'), 'x');
    const tool = findPlannerTool('rmdir')!;
    const result = await runText(tool, depsFor(t), { path: target, recursive: true });
    expect(result).toMatch(/Removed/);
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it('reports (without throwing) that a file is not a directory', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'file.txt');
    await fs.writeFile(target, 'x');
    const tool = findPlannerTool('rmdir')!;
    const result = await runText(tool, depsFor(t), { path: target });
    expect(result).toMatch(/is not a directory/);
  });

  it('refuses a path outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('rmdir')!;
    const result = await runText(tool, depsFor(t), { path: '/tmp' });
    expect(result).toMatch(/outside every project workspace/);
  });
});

describe('send_instruction', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('reports an unknown session id plainly', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('send_instruction')!;
    const result = await runText(tool, depsFor(t), { sessionId: 'does-not-exist', prompt: 'hi' });
    expect(result).toMatch(/No session found/);
  });

  it('refuses to instruct a terminal (non-structured) session', async () => {
    t = await createTestApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: t.projectDir },
    });
    const sessionId = created.json().id as string;
    const tool = findPlannerTool('send_instruction')!;
    const result = await runText(tool, depsFor(t), { sessionId, prompt: 'do something' });
    expect(result).toMatch(/terminal session/);
  });

  it('reports empty instruction text without touching the session', async () => {
    t = await createTestApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: t.projectDir },
    });
    const sessionId = created.json().id as string;
    const tool = findPlannerTool('send_instruction')!;
    const result = await runText(tool, depsFor(t), { sessionId, prompt: '   ' });
    expect(result).toMatch(/No instruction text/);
  });
});

describe('delete_worktree', () => {
  let t: TestApp;

  afterEach(async () => {
    if (t) await t.cleanup();
  });

  /** A real repo with one commit — matching this codebase's existing
      preference (see `worktree.test.ts`) for spawning real git over mocking it.
      `WorktreeService.create()` bases the new worktree off `HEAD`, which needs
      at least one commit to exist. */
  function initRepo(cwd: string): void {
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd });
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'initial'], { cwd });
  }

  it('removes a worktree and its branch', async () => {
    t = await createTestApp();
    initRepo(t.projectDir);
    const created = await t.context.worktrees.create({
      projectCwd: t.projectDir,
      branchMode: 'new',
      branchName: 'planner-wt',
    });

    const tool = findPlannerTool('delete_worktree')!;
    const result = await runText(tool, depsFor(t), { path: created.cwd });
    expect(result).toMatch(/Removed worktree/);
    await expect(fs.stat(created.cwd)).rejects.toThrow();
  });

  it('refuses when a session is still running in the worktree', async () => {
    t = await createTestApp();
    initRepo(t.projectDir);
    const created = await t.context.worktrees.create({
      projectCwd: t.projectDir,
      branchMode: 'new',
      branchName: 'planner-wt-busy',
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: created.cwd },
    });

    const tool = findPlannerTool('delete_worktree')!;
    const result = await runText(tool, depsFor(t), { path: created.cwd });
    expect(result).toMatch(/session is still running/);
    expect((await fs.stat(created.cwd)).isDirectory()).toBe(true);
  });

  it('reports a path that is not a worktree, rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('delete_worktree')!;
    const result = await runText(tool, depsFor(t), { path: t.projectDir });
    expect(result).toMatch(/Could not remove worktree/);
  });
});

describe('exec_command', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('captures stdout and reports the exit code', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('exec_command')!;
    const result = await runText(tool, depsFor(t), { cwd: t.projectDir, command: 'echo hello' });
    expect(result).toContain('exit code 0');
    expect(result).toContain('hello');
  });

  it('captures stderr and a non-zero exit code', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('exec_command')!;
    const result = await runText(tool, depsFor(t), {
      cwd: t.projectDir,
      command: 'echo oops >&2; exit 3',
    });
    expect(result).toContain('exit code 3');
    expect(result).toContain('oops');
  });

  it('runs with the cwd it was given, not the server process cwd', async () => {
    t = await createTestApp();
    await fs.writeFile(path.join(t.projectDir, 'marker.txt'), 'x');
    const tool = findPlannerTool('exec_command')!;
    const result = await runText(tool, depsFor(t), { cwd: t.projectDir, command: 'ls' });
    expect(result).toContain('marker.txt');
  });

  it('strips POCKETAGENT_ environment variables from the child', async () => {
    const prevCanary = process.env.POCKETAGENT_TEST_CANARY_SECRET;
    process.env.POCKETAGENT_TEST_CANARY_SECRET = 'must-never-leak-exec';
    try {
      t = await createTestApp();
      const tool = findPlannerTool('exec_command')!;
      const result = await runText(tool, depsFor(t), {
        cwd: t.projectDir,
        // Anchor to variable names so unrelated host/CI variables (e.g.
        // Bamboo's `bamboo_POCKETAGENT_*` plan vars) never false-positive.
        command: "env | grep -c '^POCKETAGENT_' || true",
      });
      expect(result).toContain('exit code 0');
      expect(result).toMatch(/(^|\n)0\n/);
      expect(result).not.toContain('must-never-leak-exec');
    } finally {
      if (prevCanary === undefined) delete process.env.POCKETAGENT_TEST_CANARY_SECRET;
      else process.env.POCKETAGENT_TEST_CANARY_SECRET = prevCanary;
    }
  });

  it('reports empty command without running anything', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('exec_command')!;
    const result = await runText(tool, depsFor(t), { cwd: t.projectDir, command: '   ' });
    expect(result).toMatch(/No command provided/);
  });

  it('refuses a cwd outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('exec_command')!;
    const result = await runText(tool, depsFor(t), { cwd: '/etc', command: 'echo hi' });
    expect(result).toMatch(/outside every project workspace/);
  });

  it('refuses a cwd that is not a directory', async () => {
    t = await createTestApp();
    const target = path.join(t.projectDir, 'file.txt');
    await fs.writeFile(target, 'x');
    const tool = findPlannerTool('exec_command')!;
    const result = await runText(tool, depsFor(t), { cwd: target, command: 'echo hi' });
    expect(result).toMatch(/is not a directory/);
  });

  it('finds binaries in ~/.local/bin, ~/.opencode/bin and ~/.pi/agent/bin inside a login shell on bare metal (PA-126)', async () => {
    t = await createTestApp();
    const fakeHome = path.join(t.workspaceRoot, 'fake-home');
    await fs.mkdir(path.join(fakeHome, '.local', 'bin'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.opencode', 'bin'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.pi', 'agent', 'bin'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.npm-global', 'bin'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.local', 'bin', 'pa126-agent-probe'),
      '#!/bin/sh\necho official-local\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(fakeHome, '.npm-global', 'bin', 'pa126-agent-probe'),
      '#!/bin/sh\necho fallback-npm\n',
      { mode: 0o755 },
    );
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    try {
      const tool = findPlannerTool('exec_command')!;
      const result = await runText(tool, depsFor(t), {
        cwd: t.projectDir,
        command: 'pa126-agent-probe',
      });
      expect(result).toContain('exit code 0');
      expect(result).toContain('official-local');
      expect(result).not.toContain('fallback-npm');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('bash', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('runs command with explicit cwd', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('bash')!;
    const result = await runText(tool, depsFor(t), { cwd: t.projectDir, command: 'echo hello from bash' });
    expect(result).toContain('exit code 0');
    expect(result).toContain('hello from bash');
  });

  it('defaults cwd to workspacePath when omitted', async () => {
    t = await createTestApp();
    await fs.writeFile(path.join(t.projectDir, 'bash-marker.txt'), 'content');
    const tool = findPlannerTool('bash')!;
    const deps = depsFor(t, undefined, { workspacePath: t.projectDir });
    const result = await runText(tool, deps, { command: 'ls' });
    expect(result).toContain('exit code 0');
    expect(result).toContain('bash-marker.txt');
  });

  it('defaults cwd to default planner workspace when omitted and workspacePath not set', async () => {
    t = await createTestApp();
    const defaultWs = t.context.plannerWorkspaces.getDefault()!;
    await fs.writeFile(path.join(defaultWs.path, 'default-ws-marker.txt'), 'content');
    const tool = findPlannerTool('bash')!;
    const result = await runText(tool, depsFor(t), { command: 'ls' });
    expect(result).toContain('exit code 0');
    expect(result).toContain('default-ws-marker.txt');
  });

  it('times out when command exceeds configured commandTimeoutSeconds', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('bash')!;
    const deps = depsFor(t, undefined, { commandTimeoutSeconds: 1, workspacePath: t.projectDir });
    const result = await runText(tool, deps, { command: 'sleep 3' });
    expect(result).toContain('timed out after 1s and was killed');
  });

  it('respects per-command timeout argument capped by configured timeout', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('bash')!;
    const deps = depsFor(t, undefined, { commandTimeoutSeconds: 10, workspacePath: t.projectDir });
    const result = await runText(tool, deps, { command: 'sleep 3', timeout: 1 });
    expect(result).toContain('timed out after 1s and was killed');
  });

  it('refuses a cwd outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('bash')!;
    const result = await runText(tool, depsFor(t), { cwd: '/etc', command: 'echo hi' });
    expect(result).toMatch(/outside every project workspace/);
  });
});

// ---- PA-31: web_search and url_fetch ----------------------------------------

describe('web_search', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('refuses without throwing when not configured', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('web_search')!;
    const result = await tool.execute(depsFor(t), { query: 'pocketagent' });
    expect(result).toMatch(/not configured/);
  });

  it('reports empty query without calling out', async () => {
    t = await createTestApp();
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      throw new Error('should not be called');
    }) as unknown as typeof fetch;
    const tool = findPlannerTool('web_search')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        webSearch: { enabled: true, baseUrl: 'https://omniroute.example', apiKey: 'sk-test' },
        fetchImpl,
      }),
      { query: '   ' },
    );
    expect(result).toMatch(/No search query/);
    expect(called).toBe(false);
  });

  it('POSTs to <baseUrl>/v1/search with a bearer token and returns the JSON body', async () => {
    t = await createTestApp();
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      requestUrl = String(url);
      requestInit = init;
      return new Response(JSON.stringify({ results: [{ title: 'PocketAgent' }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const tool = findPlannerTool('web_search')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        webSearch: { enabled: true, baseUrl: 'https://omniroute.example/', apiKey: 'sk-test' },
        fetchImpl,
      }),
      { query: 'pocketagent', limit: 3 },
    );

    expect(requestUrl).toBe('https://omniroute.example/v1/search');
    expect((requestInit?.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
    expect(JSON.parse(String(requestInit?.body))).toEqual({ query: 'pocketagent', limit: 3 });
    expect(result).toBe(JSON.stringify({ results: [{ title: 'PocketAgent' }] }));
  });

  it('omits the Authorization header when no API key is configured', async () => {
    t = await createTestApp();
    let requestInit: RequestInit | undefined;
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      requestInit = init;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const tool = findPlannerTool('web_search')!;
    await tool.execute(
      depsFor(t, undefined, {
        webSearch: { enabled: true, baseUrl: 'https://omniroute.example', apiKey: null },
        fetchImpl,
      }),
      { query: 'pocketagent' },
    );
    expect((requestInit?.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('reports a non-2xx response as a tool result rather than throwing', async () => {
    t = await createTestApp();
    const fetchImpl = (async () => new Response('bad gateway', { status: 502 })) as unknown as typeof fetch;
    const tool = findPlannerTool('web_search')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        webSearch: { enabled: true, baseUrl: 'https://omniroute.example', apiKey: null },
        fetchImpl,
      }),
      { query: 'pocketagent' },
    );
    expect(result).toMatch(/Web search failed: HTTP 502/);
  });
});

describe('url_fetch', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('refuses without throwing when not configured', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('url_fetch')!;
    const result = await tool.execute(depsFor(t), { url: 'https://example.com' });
    expect(result).toMatch(/not configured/);
  });

  it('refuses an invalid URL without calling out', async () => {
    t = await createTestApp();
    const fetchImpl = (async () => {
      throw new Error('should not be called');
    }) as unknown as typeof fetch;
    const tool = findPlannerTool('url_fetch')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        urlFetch: { enabled: true, baseUrl: 'https://firecrawl.example', apiKey: null },
        fetchImpl,
      }),
      { url: 'not a url' },
    );
    expect(result).toMatch(/not a valid URL/);
  });

  it('refuses a non-http(s) URL scheme without calling out', async () => {
    t = await createTestApp();
    const fetchImpl = (async () => {
      throw new Error('should not be called');
    }) as unknown as typeof fetch;
    const tool = findPlannerTool('url_fetch')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        urlFetch: { enabled: true, baseUrl: 'https://firecrawl.example', apiKey: null },
        fetchImpl,
      }),
      { url: 'file:///etc/hosts' },
    );
    expect(result).toMatch(/Refusing to fetch/);
  });

  it('POSTs to <baseUrl>/v2/scrape with no Authorization header when no key is configured', async () => {
    t = await createTestApp();
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      requestUrl = String(url);
      requestInit = init;
      return new Response(JSON.stringify({ markdown: '# Example' }), { status: 200 });
    }) as unknown as typeof fetch;

    const tool = findPlannerTool('url_fetch')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        urlFetch: { enabled: true, baseUrl: 'https://firecrawl.example/', apiKey: null },
        fetchImpl,
      }),
      { url: 'https://example.com/page' },
    );

    expect(requestUrl).toBe('https://firecrawl.example/v2/scrape');
    expect((requestInit?.headers as Record<string, string>).authorization).toBeUndefined();
    expect(JSON.parse(String(requestInit?.body))).toEqual({ url: 'https://example.com/page' });
    expect(result).toBe(JSON.stringify({ markdown: '# Example' }));
  });

  it('falls back to <baseUrl>/v1/scrape when /v2/scrape returns 404', async () => {
    t = await createTestApp();
    const seenUrls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const href = String(url);
      seenUrls.push(href);
      if (href.endsWith('/v2/scrape')) {
        return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
      }
      return new Response(JSON.stringify({ markdown: '# V1 Fallback' }), { status: 200 });
    }) as unknown as typeof fetch;

    const tool = findPlannerTool('url_fetch')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        urlFetch: { enabled: true, baseUrl: 'https://firecrawl-v1.example', apiKey: 'fc-key' },
        fetchImpl,
      }),
      { url: 'https://example.com/page' },
    );

    expect(seenUrls).toEqual([
      'https://firecrawl-v1.example/v2/scrape',
      'https://firecrawl-v1.example/v1/scrape',
    ]);
    expect(result).toBe(JSON.stringify({ markdown: '# V1 Fallback' }));
  });

  it('does not fall back to /v1/scrape on non-404 errors from /v2/scrape', async () => {
    t = await createTestApp();
    const seenUrls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      seenUrls.push(String(url));
      return new Response('upstream error', { status: 502 });
    }) as unknown as typeof fetch;

    const tool = findPlannerTool('url_fetch')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        urlFetch: { enabled: true, baseUrl: 'https://firecrawl.example', apiKey: null },
        fetchImpl,
      }),
      { url: 'https://example.com/page' },
    );

    expect(seenUrls).toEqual(['https://firecrawl.example/v2/scrape']);
    expect(result).toMatch(/URL fetch failed: HTTP 502/);
  });

  it('reports a timeout as a tool result rather than hanging the turn', async () => {
    // `createTestApp()` itself relies on real timers (real I/O, a real
    // tmux/sqlite boot) — fake timers only wrap the tool call below, so this
    // doesn't burn `TOOL_HTTP_TIMEOUT_MS` of wall-clock time on every run:
    // the abort fires the moment the timer is advanced, not after a real wait.
    t = await createTestApp();
    vi.useFakeTimers();
    try {
      const fetchImpl = ((_url: string | URL, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }) as unknown as typeof fetch;

      const tool = findPlannerTool('url_fetch')!;
      const resultPromise = tool.execute(
        depsFor(t, undefined, {
          urlFetch: { enabled: true, baseUrl: 'https://firecrawl.example', apiKey: null },
          fetchImpl,
        }),
        { url: 'https://example.com' },
      );
      await vi.runAllTimersAsync();
      expect(await resultPromise).toMatch(/URL fetch failed: Request timed out/);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- PA-44: grep_files / find_files -----------------------------------------

describe('grep_files', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('finds a matching line with a file:line prefix', async () => {
    t = await createTestApp();
    await fs.mkdir(path.join(t.projectDir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(t.projectDir, 'sub', 'a.ts'), 'const x = 1;\nfindThisNeedle();\n');

    const tool = findPlannerTool('grep_files')!;
    const result = await tool.execute(depsFor(t), { path: t.projectDir, pattern: 'findThisNeedle' });
    expect(result).toContain('sub/a.ts');
    expect(result).toContain('findThisNeedle');
  });

  it('reports no matches without throwing', async () => {
    t = await createTestApp();
    await fs.writeFile(path.join(t.projectDir, 'a.txt'), 'nothing interesting here');
    const tool = findPlannerTool('grep_files')!;
    const result = await tool.execute(depsFor(t), { path: t.projectDir, pattern: 'zzz-not-present' });
    expect(result).toBe('No matches found.');
  });

  it('respects caseInsensitive', async () => {
    t = await createTestApp();
    await fs.writeFile(path.join(t.projectDir, 'a.txt'), 'HELLO world');
    const tool = findPlannerTool('grep_files')!;
    const miss = await tool.execute(depsFor(t), { path: t.projectDir, pattern: 'hello' });
    expect(miss).toBe('No matches found.');
    const hit = await tool.execute(depsFor(t), { path: t.projectDir, pattern: 'hello', caseInsensitive: true });
    expect(hit).toContain('HELLO world');
  });

  it('reports empty pattern without running anything', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('grep_files')!;
    const result = await tool.execute(depsFor(t), { path: t.projectDir, pattern: '' });
    expect(result).toMatch(/No search pattern/);
  });

  it('refuses a path outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('grep_files')!;
    const result = await tool.execute(depsFor(t), { path: '/etc', pattern: 'root' });
    expect(result).toMatch(/outside every project workspace/);
  });
});

describe('find_files', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('finds files matching a glob', async () => {
    t = await createTestApp();
    await fs.mkdir(path.join(t.projectDir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(t.projectDir, 'sub', 'thing.spec.ts'), 'x');
    await fs.writeFile(path.join(t.projectDir, 'plain.txt'), 'x');

    const tool = findPlannerTool('find_files')!;
    const result = await tool.execute(depsFor(t), { path: t.projectDir, namePattern: '*.spec.ts' });
    expect(result).toContain(path.join(t.projectDir, 'sub', 'thing.spec.ts'));
    expect(result).not.toContain('plain.txt');
  });

  it('reports no matches without throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('find_files')!;
    const result = await tool.execute(depsFor(t), { path: t.projectDir, namePattern: '*.nonexistent-ext' });
    expect(result).toBe('No files found.');
  });

  it('refuses a path outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('find_files')!;
    const result = await tool.execute(depsFor(t), { path: '/etc', namePattern: '*' });
    expect(result).toMatch(/outside every project workspace/);
  });
});

// ---- PA-44: list_subagents ---------------------------------------------------

describe('list_subagents', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('lists the seeded default Pocket Agent and at least one coding agent', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('list_subagents')!;
    const result = JSON.parse(await tool.execute(depsFor(t), {}));
    expect(result.pocketAgents).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'pocket_agent', isDefault: true })]),
    );
    expect(result.codingAgents.length).toBeGreaterThan(0);
    expect(result.codingAgents[0]).toMatchObject({ kind: 'coding_agent' });
  });

  it("includes each Pocket Agent's identityPrompt (PA-45) and its enabled tool set", async () => {
    t = await createTestApp();
    const enabledTools = ['read_file', 'list_workspaces'];
    const tool = findPlannerTool('list_subagents')!;
    const result = JSON.parse(
      await tool.execute(
        depsFor(t, undefined, {
          subagents: { ...SUBAGENTS_UNAVAILABLE, pocketAgentEnabledTools: () => enabledTools },
        }),
        {},
      ),
    );
    const defaultAgent = result.pocketAgents.find((a: { isDefault: boolean }) => a.isDefault);
    // Never auto-populated (PA-45's own doc comment) — a freshly seeded agent
    // has no identity text yet.
    expect(defaultAgent.identityPrompt).toBeNull();
    expect(defaultAgent.enabledTools).toEqual(enabledTools);
  });
});

// ---- PA-44: get_subagent_status ----------------------------------------------

describe('get_subagent_status', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('reports "gone" for an unknown coding-agent id', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('get_subagent_status')!;
    const result = JSON.parse(await tool.execute(depsFor(t), { kind: 'coding_agent', id: 'does-not-exist' }));
    expect(result.status).toBe('gone');
  });

  it('reports "exited" for a terminal-status coding-agent session', async () => {
    t = await createTestApp();
    const sessionId = 'finished-subagent';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Subagent', 'shell', 'bash', ?, 'exited', 'terminal', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    const tool = findPlannerTool('get_subagent_status')!;
    const result = JSON.parse(await tool.execute(depsFor(t), { kind: 'coding_agent', id: sessionId }));
    expect(result.status).toBe('exited');
  });

  it('reports "idle" for a non-live coding-agent session that is not in a terminal status', async () => {
    t = await createTestApp();
    const sessionId = 'idle-subagent';
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Subagent', 'shell', 'bash', ?, 'running', 'terminal', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, Date.now());

    const tool = findPlannerTool('get_subagent_status')!;
    const result = JSON.parse(await tool.execute(depsFor(t), { kind: 'coding_agent', id: sessionId }));
    expect(result.status).toBe('idle');
  });

  it('delegates a pocket_agent id straight to PlannerToolDeps.subagents', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('get_subagent_status')!;
    const result = JSON.parse(
      await tool.execute(
        depsFor(t, undefined, {
          subagents: {
            startPocketAgentChat: async () => ({ chatId: 'unused' }),
            pocketAgentChatStatus: async (chatId) => ({ status: 'done', summary: `done: ${chatId}` }),
            pocketAgentEnabledTools: () => [],
          },
        }),
        { kind: 'pocket_agent', id: 'some-chat-id' },
      ),
    );
    expect(result).toEqual({ status: 'done', summary: 'done: some-chat-id' });
  });

  it('reports rich status facts including busyForMs, lastOutputAgoMs, and pendingApprovals', async () => {
    t = await createTestApp();
    const sessionId = 'active-subagent';
    const now = 1_700_000_000_000;
    const createdAt = now - 10000;
    t.db
      .prepare(
        `INSERT INTO sessions (id, title, agent, command, cwd, status, transport, created_at, cols, rows)
         VALUES (?, 'Subagent', 'shell', 'bash', ?, 'running', 'terminal', ?, 80, 24)`,
      )
      .run(sessionId, t.projectDir, createdAt);

    const origFind = t.context.sessions.find.bind(t.context.sessions);
    const sessionSpy = vi.spyOn(t.context.sessions, 'find').mockImplementation((id: string) => {
      const base = origFind(id);
      if (id === sessionId && base) {
        return {
          ...base,
          busy: true,
          busySince: now - 5000,
          lastActivityAt: now - 2000,
          pendingApprovalsCount: 1,
        };
      }
      return base;
    });

    const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const tool = findPlannerTool('get_subagent_status')!;
      const raw = await tool.execute(depsFor(t), { kind: 'coding_agent', id: sessionId });
      const result = JSON.parse(raw);
      expect(result.status).toBe('paused_for_approval');
      expect(result.busyForMs).toBe(5000);
      expect(result.lastOutputAgoMs).toBe(2000);
      expect(result.pendingApprovals).toBe(1);
    } finally {
      spy.mockRestore();
      sessionSpy.mockRestore();
    }
  });

  it('short-circuits repeated unchanged get_subagent_status calls with refusal', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('get_subagent_status')!;
    let calls = 0;
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        pocketAgentChatStatus: async () => ({ status: 'running', summary: 'working' }),
        checkSubagentStatusTurn: () => {
          calls++;
          if (calls > 1) {
            return {
              shortCircuit: true,
              message: 'Unchanged since your last check 2.1s ago. You are notified automatically when this finishes — end your turn now.',
            };
          }
          return { shortCircuit: false };
        },
      },
    });

    const res1 = await tool.execute(deps, { kind: 'pocket_agent', id: 'chat-1' });
    expect(JSON.parse(res1)).toEqual({ status: 'running', summary: 'working' });

    const res2 = await tool.execute(deps, { kind: 'pocket_agent', id: 'chat-1' });
    expect(res2).toContain('Unchanged since your last check');
  });
});

// ---- PA-44: start_subagent_session -------------------------------------------

describe('start_subagent_session', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('reports empty task prompt without touching anything', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t), { kind: 'coding_agent', prompt: '   ' });
    expect(result).toMatch(/No task prompt/);
  });

  it('refuses a pocket_agent spawn past the depth limit', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t, undefined, { spawnDepth: MAX_SUBAGENT_SPAWN_DEPTH }), {
      kind: 'pocket_agent',
      workspaceId: t.context.plannerWorkspaces.getDefault()!.id,
      prompt: 'do a subtask',
    });
    expect(result).toMatch(/depth limit/);
  });

  it('reports an unknown Pocket Agent workspace id', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t), {
      kind: 'pocket_agent',
      workspaceId: 'does-not-exist',
      prompt: 'do a subtask',
    });
    expect(result).toMatch(/No Pocket Agent workspace found/);
  });

  it('starts a pocket_agent chat via PlannerToolDeps.subagents and returns its handle', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = JSON.parse(
      await tool.execute(
        depsFor(t, undefined, {
          subagents: {
            startPocketAgentChat: async (workspaceId, prompt) => {
              expect(workspaceId).toBe(t.context.plannerWorkspaces.getDefault()!.id);
              expect(prompt).toContain('do a subtask');
              return { chatId: 'new-chat-id' };
            },
            pocketAgentChatStatus: async () => ({ status: 'gone', summary: '' }),
            pocketAgentEnabledTools: () => [],
          },
        }),
        {
          kind: 'pocket_agent',
          workspaceId: t.context.plannerWorkspaces.getDefault()!.id,
          prompt: 'do a subtask',
        },
      ),
    );
    expect(result).toMatchObject({ kind: 'pocket_agent', id: 'new-chat-id' });
  });

  it('requires both path and agent for a coding_agent spawn', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t), { kind: 'coding_agent', prompt: 'do a subtask' });
    expect(result).toMatch(/needs both path and agent/);
  });

  it('refuses a coding_agent path outside every workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t), {
      kind: 'coding_agent',
      path: '/etc',
      agent: 'shell',
      prompt: 'do a subtask',
    });
    expect(result).toMatch(/Cannot resolve/);
  });

  it('reports an unknown coding-agent id rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t), {
      kind: 'coding_agent',
      path: t.projectDir,
      agent: 'not-a-real-agent',
      prompt: 'do a subtask',
    });
    expect(result).toMatch(/Could not start subagent session/);
  });

  it('refuses a coding_agent spawn past the depth limit', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = await tool.execute(depsFor(t, undefined, { spawnDepth: MAX_SUBAGENT_SPAWN_DEPTH }), {
      kind: 'coding_agent',
      path: t.projectDir,
      agent: 'claude',
      prompt: 'do a subtask',
    });
    expect(result).toMatch(/depth limit/);
  });

  it('returns existing handle and status when chat already has a live coding subagent in the working tree', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const result = JSON.parse(
      await tool.execute(
        depsFor(t, undefined, {
          subagents: {
            ...SUBAGENTS_UNAVAILABLE,
            findLiveCodingSubagent: (treeRoot) => {
              expect(treeRoot).toBe(t.projectDir);
              return { id: 'existing-subagent-1', status: 'running' };
            },
          },
        }),
        {
          kind: 'coding_agent',
          path: t.projectDir,
          agent: 'claude',
          prompt: 'another task in same tree',
        },
      ),
    );
    expect(result).toMatchObject({
      kind: 'coding_agent',
      id: 'existing-subagent-1',
      status: 'running',
    });
    expect(result.message).toContain('already has an active subagent session');
    expect(result.message).toContain('get_subagent_status');
  });

  it('refuses a coding_agent spawn when the working tree is currently busy with another session', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    // Simulate busy tree in sessions.busyTreeRoots()
    const origBusy = t.context.sessions.busyTreeRoots.bind(t.context.sessions);
    t.context.sessions.busyTreeRoots = () => [t.projectDir];
    try {
      const result = await tool.execute(depsFor(t), {
        kind: 'coding_agent',
        path: t.projectDir,
        agent: 'claude',
        prompt: 'do a task',
      });
      expect(result).toMatch(/currently busy with another running session/);
      expect(result).toContain(t.projectDir);
    } finally {
      t.context.sessions.busyTreeRoots = origBusy;
    }
  });

  it('refuses subagent spawn when per-turn spawn cap is reached', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const codingResult = await tool.execute(
      depsFor(t, undefined, {
        subagents: {
          ...SUBAGENTS_UNAVAILABLE,
          spawnsThisTurn: () => MAX_SUBAGENT_SPAWNS_PER_TURN,
        },
      }),
      {
        kind: 'coding_agent',
        path: t.projectDir,
        agent: 'claude',
        prompt: 'do a task',
      },
    );
    expect(codingResult).toMatch(/already spawned 3 subagent\(s\) this turn/);

    const pocketResult = await tool.execute(
      depsFor(t, undefined, {
        subagents: {
          ...SUBAGENTS_UNAVAILABLE,
          spawnsThisTurn: () => MAX_SUBAGENT_SPAWNS_PER_TURN,
        },
      }),
      {
        kind: 'pocket_agent',
        workspaceId: t.context.plannerWorkspaces.getDefault()!.id,
        prompt: 'do a task',
      },
    );
    expect(pocketResult).toMatch(/already spawned 3 subagent\(s\) this turn/);

    // Respects configured maxSubagentSpawnsPerTurn
    const customResult = await tool.execute(
      depsFor(t, undefined, {
        maxSubagentSpawnsPerTurn: 5,
        subagents: {
          ...SUBAGENTS_UNAVAILABLE,
          spawnsThisTurn: () => 5,
        },
      }),
      {
        kind: 'coding_agent',
        path: t.projectDir,
        agent: 'claude',
        prompt: 'do a task',
      },
    );
    expect(customResult).toMatch(/already spawned 5 subagent\(s\) this turn \(limit is 5\)/);
  });

  it('passes plannerChatId to sessions.create and preserves provenance (PA-75)', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('start_subagent_session')!;
    const plannerChatId = 'test-planner-chat-provenance';
    t.context.db.prepare(
      'INSERT INTO planner_chats (id, workspace_name, title, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?)'
    ).run(plannerChatId, 'Default', 'Planner Chat', 1000, 1000);

    const raw = await tool.execute(
      depsFor(t, undefined, {
        plannerChatId,
      }),
      {
        kind: 'coding_agent',
        path: t.projectDir,
        agent: 'claude',
        prompt: 'investigate bug',
      },
    );
    const result = JSON.parse(raw);
    expect(result.kind).toBe('coding_agent');
    expect(result.id).toBeDefined();

    const sess = t.context.sessions.get(result.id);
    expect(sess).toBeDefined();
    expect(sess?.plannerChatId).toBe(plannerChatId);

    const listed = t.context.sessions.listByPlannerChatId(plannerChatId);
    expect(listed.map((s) => s.id)).toContain(result.id);
  });
});

/**
 * PA-53: `send_telegram_message`. The tool itself never talks to
 * `TelegramBotStore`/`TelegramLinksStore` directly — it only ever sees
 * whatever `PlannerToolDeps.telegram` hands it — so this exercises exactly
 * the boundary a real `PlannerChatService.executeTool` call builds: a fixed
 * `links` list (what's currently paired) and a `send` function (how to
 * actually deliver). The "only an already-paired id, never an arbitrary one"
 * refusal is the load-bearing behavior here, mirroring `exec_command`'s own
 * input-validation posture.
 */
describe('send_telegram_message', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('refuses an id that is not in the paired list, without calling send', async () => {
    t = await createTestApp();
    let called = false;
    const tool = findPlannerTool('send_telegram_message')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        telegram: {
          links: [{ botId: 'telegram:bot-1', telegramChatId: '111', label: '@alice' }],
          send: async () => {
            called = true;
            return { ok: true };
          },
        },
      }),
      { telegramChatId: '999', text: 'hi' },
    );
    expect(result).toMatch(/not a paired Telegram id/);
    expect(result).toContain('111');
    expect(called).toBe(false);
  });

  it('delivers to a paired id via the bot it is paired through', async () => {
    t = await createTestApp();
    const sent: { botId: string; telegramChatId: string; text: string }[] = [];
    const tool = findPlannerTool('send_telegram_message')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        telegram: {
          links: [{ botId: 'telegram:bot-1', telegramChatId: '111', label: null }],
          send: async (botId, telegramChatId, text) => {
            sent.push({ botId, telegramChatId, text });
            return { ok: true };
          },
        },
      }),
      { telegramChatId: '111', text: 'hello from the agent' },
    );
    expect(result).toMatch(/Message sent to 111/);
    expect(sent).toEqual([{ botId: 'telegram:bot-1', telegramChatId: '111', text: 'hello from the agent' }]);
  });

  it('folds a delivery failure into the tool result rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('send_telegram_message')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        telegram: {
          links: [{ botId: 'telegram:bot-1', telegramChatId: '111', label: null }],
          send: async () => ({ ok: false, error: 'Telegram API rejected the message.' }),
        },
      }),
      { telegramChatId: '111', text: 'hi' },
    );
    expect(result).toMatch(/Failed to send message: Telegram API rejected the message\./);
  });

  it('refuses empty telegramChatId or text before ever consulting the paired list', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('send_telegram_message')!;
    expect(await tool.execute(depsFor(t), { telegramChatId: '', text: 'hi' })).toMatch(/No telegramChatId/);
    expect(await tool.execute(depsFor(t), { telegramChatId: '111', text: '  ' })).toMatch(/No message text/);
  });

  it('is gated by the approval flow like every other mutating tool (readOnly: false)', () => {
    const tool = findPlannerTool('send_telegram_message')!;
    expect(tool.readOnly).toBe(false);
  });

  /**
   * Regression for the PA-53 debug report: the model called `list_workspaces`
   * (per this tool's own, then-wrong, description) looking for a paired
   * Telegram id, found nothing relevant, and gave up rather than ever
   * attempting `send_telegram_message` itself. Pins the description to the
   * tool that actually answers the question, so a future edit can't silently
   * repoint it at something equally useless.
   */
  it("points the model at list_telegram_links, not an unrelated tool, to discover paired ids", () => {
    const tool = findPlannerTool('send_telegram_message')!;
    expect(tool.description).toContain('list_telegram_links');
    expect(tool.description).not.toContain('list_workspaces');
  });
});

/**
 * PA-53 (debug follow-up): without this, a model that doesn't already know a
 * paired Telegram id has no way to learn one — there is no picker, and the id
 * is a bare number with no mnemonic to guess. Read-only and exempt from the
 * approval gate for the same reason `list_workspaces`/`list_sessions` are: it
 * discloses nothing `send_telegram_message`'s own refusal message doesn't
 * already reveal.
 */
describe('list_telegram_links', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('reports every currently paired id and label', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('list_telegram_links')!;
    const result = await tool.execute(
      depsFor(t, undefined, {
        telegram: {
          links: [
            { botId: 'telegram:bot-1', telegramChatId: '111', label: '@alice' },
            { botId: 'telegram:bot-1', telegramChatId: '222', label: null },
          ],
          send: async () => ({ ok: true }),
        },
      }),
      {},
    );
    expect(JSON.parse(result)).toEqual([
      { telegramChatId: '111', label: '@alice' },
      { telegramChatId: '222', label: null },
    ]);
  });

  it('says so, rather than returning an empty array, when nothing is paired', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('list_telegram_links')!;
    const result = await tool.execute(depsFor(t), {});
    expect(result).toMatch(/no telegram ids are currently paired/i);
  });

  it('is exempt from the approval gate', () => {
    const tool = findPlannerTool('list_telegram_links')!;
    expect(tool.readOnly).toBe(true);
  });
});

/**
 * PA-56: "add internal tool allow pocket agent (planner) access settings" —
 * read/update access to general settings, webhooks, scheduled jobs, custom
 * Claude providers and Telegram bots. The load-bearing behaviours these tests
 * protect: no secret (webhook HMAC secret, provider API key, bot token) is
 * ever readable through any of these tools; `update_settings` cannot touch
 * `skipPermissionsEnabled` under any circumstances; and `update_webhook`/
 * `update_cron_job` run the exact same validation (agent-transport rules,
 * cwd resolution) their own HTTP routes do, rather than a second copy.
 */
describe('read_settings / update_settings (PA-56)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('read_settings reports general settings and every resource, with no secret anywhere', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('read_settings')!;
    const raw = await tool.execute(depsFor(t), {});
    const result = JSON.parse(raw);
    expect(result.general.maxSessions).toBe(t.context.config.maxSessions);
    expect(result.general.skipPermissionsEnabled).toBe(false);
    expect(result.customClaudeProviders).toEqual([]);
    expect(result.webhooks).toEqual([]);
    expect(result.cronJobs).toEqual([]);
    expect(result.telegramBots).toEqual([]);
    expect(raw).not.toMatch(/ciphertext/i);
    expect(raw.toLowerCase()).not.toContain('"secret"');
  });

  it('update_settings changes a general setting and read_settings reflects it', async () => {
    t = await createTestApp();
    const update = findPlannerTool('update_settings')!;
    const result = await update.execute(depsFor(t), { settings: { maxSessions: 12 } });
    expect(result).toMatch(/Updated: maxSessions/);
    expect(t.context.config.maxSessions).toBe(12);

    const read = findPlannerTool('read_settings')!;
    const after = JSON.parse(await read.execute(depsFor(t), {}));
    expect(after.general.maxSessions).toBe(12);
  });

  it('refuses to change skipPermissionsEnabled under any circumstances', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_settings')!;
    const before = t.context.sessions.getGlobalSkipPermissions();
    const result = await tool.execute(depsFor(t), { settings: { skipPermissionsEnabled: true } });
    expect(result).toMatch(/skipPermissionsEnabled cannot be changed through this tool/);
    expect(t.context.sessions.getGlobalSkipPermissions()).toBe(before);
  });

  it('reports a validation failure rather than applying an out-of-range value', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_settings')!;
    const before = t.context.config.maxSessions;
    const result = await tool.execute(depsFor(t), { settings: { maxSessions: 999999 } });
    expect(result).toMatch(/Refusing/);
    expect(t.context.config.maxSessions).toBe(before);
  });

  it('leaves settings untouched and says so when the patch names no recognized key', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_settings')!;
    const result = await tool.execute(depsFor(t), { settings: { notARealSetting: 1 } });
    expect(result).toMatch(/Nothing changed/);
  });
});

describe('create_webhook (PA-227)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('creates an HMAC webhook via route validation, returns the one-time secret, and leaves read_settings secret-free', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('create_webhook')!;
    const raw = await tool.execute(depsFor(t), {
      webhook: {
        name: 'Forgejo Issues',
        cwd: t.projectDir,
        agent: 'claude',
        config: {
          type: 'forgejo-issue',
          filter: { repos: ['stoneshi/pocketagent'] },
          repoMap: [{ repo: 'StoneShi/PocketAgent', cwd: t.projectDir }],
        },
      },
    });
    const created = JSON.parse(raw);
    expect(created.webhook.name).toBe('Forgejo Issues');
    expect(created.webhook.slug).toMatch(/^forgejo-issues-[a-f0-9]{4}$/);
    expect(created.webhook.type).toBe('forgejo-issue');
    expect(created.webhook.authMode).toBe('hmac');
    expect(created.webhook.skipPermissionsEnabled).toBe(false);
    expect(created.webhook.config.repoMap).toEqual([{ repo: 'stoneshi/pocketagent', cwd: t.projectDir }]);
    expect(typeof created.secret).toBe('string');
    expect(created.secret.length).toBeGreaterThanOrEqual(32);
    expect(created.token).toBeUndefined();

    // `read_settings` lists the new webhook without exposing its secret.
    const read = findPlannerTool('read_settings')!;
    const settingsRaw = await read.execute(depsFor(t), {});
    expect(settingsRaw).not.toContain(created.secret);
    const settings = JSON.parse(settingsRaw);
    expect(settings.webhooks).toEqual([
      expect.objectContaining({ id: created.webhook.id, slug: created.webhook.slug }),
    ]);
  });

  it('creates a bearer-mode Bamboo webhook and returns both secret and one-time bearer token', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('create_webhook')!;
    const raw = await tool.execute(depsFor(t), {
      webhook: {
        name: 'Bamboo CI',
        slug: 'bamboo-ci',
        authMode: 'bearer',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'bamboo', filter: {} },
      },
    });
    const created = JSON.parse(raw);
    expect(created.webhook.type).toBe('bamboo');
    expect(created.webhook.authMode).toBe('bearer');
    expect(typeof created.secret).toBe('string');
    expect(typeof created.token).toBe('string');
    expect(created.token.length).toBeGreaterThanOrEqual(32);
  });

  it('refuses skipPermissions and client-supplied secrets', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('create_webhook')!;
    const base = {
      name: 'Guarded Hook',
      cwd: t.projectDir,
      agent: 'claude',
      config: { type: 'jira', filter: {} },
    };
    const skipRes = await tool.execute(depsFor(t), { webhook: { ...base, skipPermissions: true } });
    expect(skipRes).toMatch(/Refusing: skipPermissions cannot be set/);

    const skipFalseRes = await tool.execute(depsFor(t), { webhook: { ...base, skipPermissions: false } });
    expect(skipFalseRes).toMatch(/Refusing: skipPermissions cannot be set/);

    const secretRes = await tool.execute(depsFor(t), { webhook: { ...base, secret: 'weak-secret' } });
    expect(secretRes).toMatch(/Refusing: secret cannot be supplied/);

    const tokenRes = await tool.execute(depsFor(t), { webhook: { ...base, token: 'weak-token' } });
    expect(tokenRes).toMatch(/Refusing: token cannot be supplied/);

    expect(t.context.webhooks.list()).toHaveLength(0);
  });

  it('runs the same validation and duplicate-slug checks as POST /api/webhooks', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('create_webhook')!;

    const badBamboo = await tool.execute(depsFor(t), {
      webhook: {
        name: 'Bad Bamboo',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'bamboo', filter: {} },
      },
    });
    expect(badBamboo).toMatch(/bearer-token auth/);

    const badAgent = await tool.execute(depsFor(t), {
      webhook: {
        name: 'Bad Agent',
        cwd: t.projectDir,
        agent: 'does-not-exist',
        config: { type: 'jira', filter: {} },
      },
    });
    expect(badAgent).toMatch(/No such agent/);

    const badCwd = await tool.execute(depsFor(t), {
      webhook: {
        name: 'Outside Folder',
        cwd: '/',
        agent: 'claude',
        config: { type: 'jira', filter: {} },
      },
    });
    expect(badCwd).toMatch(/^Refusing:/);

    const first = JSON.parse(
      await tool.execute(depsFor(t), {
        webhook: {
          name: 'Triage',
          slug: 'dup-slug',
          cwd: t.projectDir,
          agent: 'claude',
          config: { type: 'jira', filter: {} },
        },
      }),
    );
    expect(first.webhook.slug).toBe('dup-slug');

    const dup = await tool.execute(depsFor(t), {
      webhook: {
        name: 'Triage 2',
        slug: 'dup-slug',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'jira', filter: {} },
      },
    });
    expect(dup).toMatch(/already in use/);
  });

  it('refuses cleanly when webhooks are not wired', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('create_webhook')!;
    const result = await tool.execute(depsFor(t, undefined, { webhooks: null }), {
      webhook: {
        name: 'Offline',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'jira', filter: {} },
      },
    });
    expect(result).toMatch(/not available/);
  });
});

describe('update_webhook (PA-56)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  async function createWebhook(): Promise<string> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/webhooks',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Triage',
        slug: 'triage-pa-56',
        cwd: t.projectDir,
        agent: 'claude',
        config: { type: 'jira', filter: {} },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().webhook.id as string;
  }

  it('updates an existing webhook through the same validation the route uses, and never carries the secret', async () => {
    t = await createTestApp();
    const id = await createWebhook();
    const tool = findPlannerTool('update_webhook')!;
    const raw = await tool.execute(depsFor(t), {
      id,
      patch: {
        name: 'Triage bugs',
        config: {
          type: 'jira',
          filter: {},
          projectMap: [{ projectKey: 'pa', cwd: t.projectDir }],
        },
      },
    });
    const updated = JSON.parse(raw);
    expect(updated.name).toBe('Triage bugs');
    expect(updated.config.projectMap).toEqual([{ projectKey: 'PA', cwd: t.projectDir }]);
    // `secretSetAt` (a timestamp) is expected and fine; the plaintext secret
    // itself — `Webhook` has no such field at all (see its own doc comment) —
    // must never appear.
    expect(updated.secret).toBeUndefined();
    expect(updated.token).toBeUndefined();
  });

  it('reports an unknown webhook id rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_webhook')!;
    const result = await tool.execute(depsFor(t), { id: 'does-not-exist', patch: { name: 'x' } });
    expect(result).toMatch(/No such webhook/);
  });

  it('runs the same agent-transport check the route does', async () => {
    t = await createTestApp();
    const id = await createWebhook();
    const tool = findPlannerTool('update_webhook')!;
    const result = await tool.execute(depsFor(t), { id, patch: { agent: 'does-not-exist' } });
    expect(result).toMatch(/No such agent/);
  });

  it('refuses cleanly, rather than throwing, when webhooks are not wired', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_webhook')!;
    const result = await tool.execute(depsFor(t, undefined, { webhooks: null }), {
      id: 'anything',
      patch: {},
    });
    expect(result).toMatch(/not available/);
  });
});

describe('update_cron_job (PA-56)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  async function createJob(): Promise<string> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Nightly triage',
        cwd: t.projectDir,
        agent: 'claude',
        prompt: 'Triage overnight issues.',
        cronExpr: '0 9 * * *',
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }

  it('updates an existing scheduled job through the same validation the route uses', async () => {
    t = await createTestApp();
    const id = await createJob();
    const tool = findPlannerTool('update_cron_job')!;
    const result = await tool.execute(depsFor(t), {
      id,
      patch: { prompt: 'Triage overnight issues, twice as hard.' },
    });
    expect(JSON.parse(result).prompt).toBe('Triage overnight issues, twice as hard.');
  });

  it('reports an unknown job id rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_cron_job')!;
    const result = await tool.execute(depsFor(t), { id: 'does-not-exist', patch: {} });
    expect(result).toMatch(/No such scheduled job/);
  });

  it('runs the same agent-transport check the route does', async () => {
    t = await createTestApp();
    const id = await createJob();
    const tool = findPlannerTool('update_cron_job')!;
    const result = await tool.execute(depsFor(t), { id, patch: { agent: 'does-not-exist' } });
    expect(result).toMatch(/No such agent/);
  });

  it('refuses cleanly, rather than throwing, when scheduled jobs are not wired', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_cron_job')!;
    const result = await tool.execute(depsFor(t, undefined, { cron: null }), {
      id: 'anything',
      patch: {},
    });
    expect(result).toMatch(/not available/);
  });

  it('validates and persists docWorkspaceId via resolveCronJobUpdatePatch (PA-328)', async () => {
    t = await createTestApp();
    const vaultRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: {
        mode: 'new',
        name: 'Tool Test Vault',
        parentDir: t.workspaceRoot,
        folderName: 'tool-test-vault',
      },
    });
    expect(vaultRes.statusCode).toBe(201);
    const vaultId = (vaultRes.json() as { id: string }).id;

    // Coding agent job rejects docWorkspaceId.
    const codingJobId = await createJob();
    const tool = findPlannerTool('update_cron_job')!;
    const badCoding = await tool.execute(depsFor(t), {
      id: codingJobId,
      patch: { docWorkspaceId: vaultId },
    });
    expect(badCoding).toMatch(/Refusing:.*pocketagent/i);

    // Pocket Agent job accepts a valid vault id and rejects a nonexistent one.
    const paRes = await t.app.inject({
      method: 'POST',
      url: '/api/cron/jobs',
      headers: authHeaders(t.cookie),
      payload: {
        name: 'Vault Digest',
        cwd: '',
        agent: 'pocketagent',
        prompt: 'Summarize notes.',
        cronExpr: '0 9 * * *',
      },
    });
    expect(paRes.statusCode).toBe(201);
    const paJobId = paRes.json().id as string;

    const missingVault = await tool.execute(depsFor(t), {
      id: paJobId,
      patch: { docWorkspaceId: 'dws_missing' },
    });
    expect(missingVault).toMatch(/Refusing:.*not found/i);

    const attached = JSON.parse(
      await tool.execute(depsFor(t), {
        id: paJobId,
        patch: { docWorkspaceId: vaultId },
      }),
    ) as { docWorkspaceId: string | null; docWorkspaceName: string | null };
    expect(attached.docWorkspaceId).toBe(vaultId);
    expect(attached.docWorkspaceName).toBe('Tool Test Vault');
  });
});

describe('update_custom_claude_provider (PA-56)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  function withEncKey(): Promise<TestApp> {
    const encKey = crypto.randomBytes(SECRET_KEY_BYTES).toString('base64');
    return createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: encKey });
  }

  it('updates a provider and never accepts, changes or returns the API key', async () => {
    t = await withEncKey();
    const created = t.context.customClaudeProviders.create({
      name: 'DeepSeek',
      providerKind: 'claude-compatible',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-should-never-appear',
      models: ['deepseek-v4-pro'],
      defaultModel: 'deepseek-v4-pro',
    });
    const tool = findPlannerTool('update_custom_claude_provider')!;
    const raw = await tool.execute(depsFor(t), { id: created.id, patch: { name: 'DeepSeek Renamed' } });
    const updated = JSON.parse(raw);
    expect(updated.name).toBe('DeepSeek Renamed');
    expect(raw).not.toMatch(/sk-should-never-appear/);
    expect(raw).not.toMatch(/ciphertext/i);
  });

  it('refuses an apiKey field outright, without touching the stored provider', async () => {
    t = await withEncKey();
    const created = t.context.customClaudeProviders.create({
      name: 'DeepSeek',
      providerKind: 'claude-compatible',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-should-never-appear',
      models: ['deepseek-v4-pro'],
      defaultModel: 'deepseek-v4-pro',
    });
    const tool = findPlannerTool('update_custom_claude_provider')!;
    const result = await tool.execute(depsFor(t), {
      id: created.id,
      patch: { name: 'Should not apply', apiKey: 'sk-new' },
    });
    expect(result).toMatch(/can never set, change or read the API key/);
    expect(t.context.customClaudeProviders.get(created.id).name).toBe('DeepSeek');
  });

  it('reports an unknown provider id rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_custom_claude_provider')!;
    const result = await tool.execute(depsFor(t), { id: 'does-not-exist', patch: { name: 'x' } });
    expect(result).toMatch(/No such/i);
  });
});

describe('update_telegram_bot (PA-56)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  function withEncKey(): Promise<TestApp> {
    const encKey = crypto.randomBytes(SECRET_KEY_BYTES).toString('base64');
    return createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: encKey });
  }

  it('updates a bot and never accepts, changes or returns its token', async () => {
    t = await withEncKey();
    const bot = t.context.telegramBots.create({ name: 'Bot', botToken: 'tok-should-never-appear' });
    const tool = findPlannerTool('update_telegram_bot')!;
    const raw = await tool.execute(depsFor(t), { id: bot.id, patch: { name: 'Renamed Bot' } });
    const updated = JSON.parse(raw);
    expect(updated.name).toBe('Renamed Bot');
    expect(raw).not.toMatch(/tok-should-never-appear/);
  });

  it('refuses a botToken field outright, without touching the stored bot', async () => {
    t = await withEncKey();
    const bot = t.context.telegramBots.create({ name: 'Bot', botToken: 'tok-should-never-appear' });
    const tool = findPlannerTool('update_telegram_bot')!;
    const result = await tool.execute(depsFor(t), {
      id: bot.id,
      patch: { name: 'Should not apply', botToken: 'new-token' },
    });
    expect(result).toMatch(/can never set, change or read the bot token/);
    expect(t.context.telegramBots.get(bot.id).name).toBe('Bot');
  });

  it('reports an unknown bot id rather than throwing', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_telegram_bot')!;
    const result = await tool.execute(depsFor(t), { id: 'does-not-exist', patch: { name: 'x' } });
    expect(result).toMatch(/No such/i);
  });

  it('refuses cleanly, rather than throwing, when Telegram is not wired', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('update_telegram_bot')!;
    const result = await tool.execute(depsFor(t, undefined, { telegramBots: null }), {
      id: 'anything',
      patch: {},
    });
    expect(result).toMatch(/not available/);
  });
});

// ---- PA-78: check_back_in ---------------------------------------------------

describe('check_back_in', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('is readOnly: true so it never blocks on approvals', () => {
    const tool = findPlannerTool('check_back_in')!;
    expect(tool.readOnly).toBe(true);
  });

  it('rejects invalid or out-of-range seconds', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('check_back_in')!;
    expect(await tool.execute(depsFor(t), { seconds: 0 })).toMatch(/between 1 and 300/);
    expect(await tool.execute(depsFor(t), { seconds: 301 })).toMatch(/between 1 and 300/);
    expect(await tool.execute(depsFor(t), { seconds: 'foo' as unknown as number })).toMatch(/between 1 and 300/);
  });

  it('schedules timer via subagents dependency and records action', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('check_back_in')!;
    let scheduledSeconds = 0;
    let actionRecorded = false;
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        scheduleCheckBackIn: (s) => {
          scheduledSeconds = s;
          return { ok: true };
        },
        recordAction: () => {
          actionRecorded = true;
        },
      },
    });
    const result = await tool.execute(deps, { seconds: 15 });
    expect(scheduledSeconds).toBe(15);
    expect(actionRecorded).toBe(true);
    expect(result).toMatch(/Timer scheduled to wake in 15 second\(s\)/);
  });

  it('refuses when wake action budget is exhausted', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('check_back_in')!;
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        wakeBudgetExhausted: () => true,
      },
    });
    const result = await tool.execute(deps, { seconds: 10 });
    expect(result).toMatch(/wake-driven turns is exhausted/);
  });

  it("names an orchestration run's own reason instead of the wake budget", async () => {
    t = await createTestApp();
    const reason = 'Epic orchestration is in terminal state "completed" and cannot run further subagent actions.';
    for (const [name, args] of [
      ['check_back_in', { seconds: 10 }],
      ['start_subagent_session', { kind: 'coding_agent', prompt: 'merge the epic branch', cwd: '/tmp' }],
      ['send_instruction', { sessionId: 's1', prompt: 'merge' }],
    ] as const) {
      const deps = depsFor(t, undefined, {
        subagents: {
          ...SUBAGENTS_UNAVAILABLE,
          wakeBudgetExhausted: () => true,
          actionBudgetReason: () => reason,
        },
      });
      const result = await findPlannerTool(name)!.execute(deps, args as Record<string, unknown>);
      expect(result, name).toBe(`Refusing: ${reason}`);
      expect(result, name).not.toMatch(/wake-driven/);
    }
  });

  it('reports error when scheduleCheckBackIn fails', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('check_back_in')!;
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        scheduleCheckBackIn: () => ({ ok: false, error: 'Too many active timers' }),
      },
    });
    const result = await tool.execute(deps, { seconds: 10 });
    expect(result).toMatch(/Too many active timers/);
  });
});

// ---- PA-78: stop_subagent ---------------------------------------------------

describe('stop_subagent', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('is readOnly: false so it is gated by the approval flow', () => {
    const tool = findPlannerTool('stop_subagent')!;
    expect(tool.readOnly).toBe(false);
  });

  it('restricts kind parameter enum to coding_agent', () => {
    const tool = findPlannerTool('stop_subagent')!;
    const schema = tool.parameters as {
      properties?: { kind?: { enum?: string[] } };
    };
    expect(schema.properties?.kind?.enum).toEqual(['coding_agent']);
  });

  it('reports when stop_subagent is not available in the environment', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('stop_subagent')!;
    const result = await tool.execute(depsFor(t), { kind: 'coding_agent', id: 'does-not-exist' });
    expect(result).toBe('stop_subagent is not available in this environment.');
  });

  it('delegates coding_agent stop to subagents dependency', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('stop_subagent')!;
    let stoppedKind = '';
    let stoppedId = '';
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        stopSubagent: async (kind, id) => {
          stoppedKind = kind;
          stoppedId = id;
          return { ok: true, message: `Terminated coding subagent session ${id}.` };
        },
      },
    });
    const result = await tool.execute(deps, { kind: 'coding_agent', id: 'session-123' });
    expect(result).toBe('Terminated coding subagent session session-123.');
    expect(stoppedKind).toBe('coding_agent');
    expect(stoppedId).toBe('session-123');
  });

  it('delegates pocket_agent stop to subagents dependency', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('stop_subagent')!;
    let stoppedKind = '';
    let stoppedId = '';
    const deps = depsFor(t, undefined, {
      subagents: {
        ...SUBAGENTS_UNAVAILABLE,
        stopSubagent: async (kind, id) => {
          stoppedKind = kind;
          stoppedId = id;
          return { ok: true, message: `Stopped pocket agent ${id}` };
        },
      },
    });
    const result = await tool.execute(deps, { kind: 'pocket_agent', id: 'chat-123' });
    expect(result).toBe('Stopped pocket agent chat-123');
    expect(stoppedKind).toBe('pocket_agent');
    expect(stoppedId).toBe('chat-123');
  });
});

// ---- PA-144: search_documents vs grep_files ---------------------------------

describe('search_documents vs grep_files (PA-144)', () => {
  let t: TestApp;
  let tmpDir: string | null = null;

  afterEach(async () => {
    if (t) await t.cleanup();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('pins search_documents as readOnly and parallel-safe, and clearly distinguishes it from grep_files and sheet_find in both descriptions', () => {
    const searchDocs = findPlannerTool('search_documents')!;
    const grepFiles = findPlannerTool('grep_files')!;

    expect(searchDocs).toBeDefined();
    expect(searchDocs.readOnly).toBe(true);
    expect(PARALLEL_SAFE_TOOLS.has('search_documents')).toBe(true);

    // search_documents description must name hybrid FTS5 + semantic embeddings,
    // located snippets (p.12, §3.2, slide 7, Summary!A1:F40), version (baseVersion),
    // and direct exact/regex matches to grep_files and exact cell/formula lookups to sheet_find.
    expect(searchDocs.description).toMatch(/FTS5/i);
    expect(searchDocs.description).toMatch(/semantic|embedding/i);
    expect(searchDocs.description).toMatch(/p\.12/);
    expect(searchDocs.description).toMatch(/baseVersion|version/i);
    expect(searchDocs.description).toMatch(/grep_files/);
    expect(searchDocs.description).toMatch(/sheet_find/);

    // grep_files description must direct conceptual/natural-language/semantic document
    // searches across PDFs, Word docs, slide decks, spreadsheets, or notes to search_documents.
    expect(grepFiles.description).toMatch(/exact|regex/i);
    expect(grepFiles.description).toMatch(/search_documents/);
  });

  it('returns located snippets wrapped in the nonce fence with version hash and records last-read version for baseVersion checks', async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pa-144-tools-'));
    const wsDir = path.join(tmpDir, 'docs');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.writeFile(
      path.join(wsDir, 'policy.md'),
      [
        '# 1 Overview',
        'General company policy.',
        '',
        '## 2.4 Data Retention',
        'Customer audit logs are retained for 365 days before archival.',
      ].join('\n'),
      'utf8',
    );

    t = await createTestApp();
    const docWs = t.context.docWorkspaces.create({
      name: 'Policy Docs',
      path: wsDir,
      indexMode: 'keyword',
    });

    const searchTool = findPlannerTool('search_documents')!;
    const deps = depsFor(t, null, {
      docWorkspaceId: docWs.id,
      plannerChatId: 'chat-pa144-tool',
    });

    const out = await runText(searchTool, deps, {
      query: 'audit logs retained 365 days',
    });
    expect(out).toContain('[search_documents query="audit logs retained 365 days" | mode=keyword');
    expect(out).toContain('<<<FILE search_documents ');
    expect(out).toContain('policy.md §2.4 Data Retention');
    expect(out).toMatch(/version=[0-9a-f]{64}/);

    // Calling without an attached or registered document workspace returns a clear instructional error.
    t.context.docWorkspaces.delete(docWs.id);
    const noWsDeps = depsFor(t, null, { docWorkspaceId: null });
    const noWsRes = await searchTool.execute(noWsDeps, { query: 'audit logs' });
    expect(typeof noWsRes === 'object' && noWsRes.isError).toBe(true);
    expect(typeof noWsRes === 'object' ? noWsRes.content : noWsRes).toMatch(
      /No document workspace is attached to this chat/i,
    );
  });
});

