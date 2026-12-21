import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, TranscriptSearchResponse, TranscriptSearchStatus } from '@pocketagent/protocol';
import { AgyTranscriptStore } from '../src/conversations/agy.js';
import { encodeProjectDir } from '../src/conversations/index.js';
import { PiTranscriptStore } from '../src/conversations/pi.js';
import { hideChat, pruneOldSessions } from '../src/db/index.js';
import { EventBuffer } from '../src/terminal/event-buffer.js';
import {
  transcriptSourceKey,
  writeTranscriptSearchIndexMode,
} from '../src/transcript-search/index.js';
import {
  authHeaders,
  createTestApp,
  TEST_AGENT_ID,
  type TestApp,
} from './helpers.js';

function writeClaudeTranscript(
  projectsDir: string,
  cwd: string,
  sessionId: string,
  lines: Record<string, unknown>[],
): string {
  const dir = path.join(projectsDir, encodeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return file;
}

function writeAgyTranscript(
  brainDir: string,
  conversationId: string,
  lines: Record<string, unknown>[],
  annotationTitle?: string,
): string {
  const logsDir = path.join(brainDir, conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const file = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  if (annotationTitle !== undefined) {
    const annDir = path.join(path.dirname(brainDir), 'annotations');
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(
      path.join(annDir, `${conversationId}.pbtxt`),
      `title:"${annotationTitle.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`,
      'utf8',
    );
  }
  return file;
}

function writePiTranscript(
  sessionsDir: string,
  cwd: string,
  conversationId: string,
  messages: Array<{ timestamp: string; message: Record<string, unknown> }>,
  headerTimestamp = '2026-06-01T10:00:00.000Z',
): string {
  const encoded = `--${cwd.replace(/^\//, '').replace(/\//g, '-')}--`;
  const dir = path.join(sessionsDir, encoded);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-06-01T10-00-00-000Z_${conversationId}.jsonl`);
  const records = [
    { type: 'session', version: 3, id: conversationId, timestamp: headerTimestamp, cwd },
    ...messages.map((m, idx) => ({
      type: 'message',
      id: `m${idx}`,
      parentId: idx === 0 ? null : `m${idx - 1}`,
      timestamp: m.timestamp,
      message: m.message,
    })),
  ];
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return file;
}

function insertSessionRow(
  t: TestApp,
  opts: {
    id: string;
    agent: string;
    cwd: string;
    agentSessionId: string | null;
    title?: string;
    transport?: 'structured' | 'terminal';
    adoptTargetId?: string | null;
    status?: string;
    createdAt?: number;
    lastActivityAt?: number;
  },
): void {
  const createdAt = opts.createdAt ?? Date.now();
  t.db
    .prepare(
      `INSERT INTO sessions (
         id, title, agent, command, args_json, cwd, env_keys_json,
         status, cols, rows, created_at, last_activity_at, transport,
         agent_session_id, adopt_target_id
       ) VALUES (?, ?, ?, '', '[]', ?, '[]', ?, 80, 24, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.id,
      opts.title ?? `${opts.agent} chat`,
      opts.agent,
      opts.cwd,
      opts.status ?? 'killed',
      createdAt,
      opts.lastActivityAt ?? createdAt,
      opts.transport ?? 'structured',
      opts.agentSessionId,
      opts.adoptTargetId ?? null,
    );
}

describe('PA-321: Chat transcript search engine, multi-source indexers, backfill, and API', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('indexes Pocket Agent chats on turn completion, rename, clear, and delete', async () => {
    const t = await createTestApp();
    cleanups.push(() => t.cleanup());

    const wsList = t.context.plannerWorkspaces.list();
    const defaultWs = wsList[0]!;
    const chat = t.context.plannerChats.create({ workspaceId: defaultWs.id, title: 'Sprint Planning' });

    // Record a live turn (triggers `onChatTurnComplete` hook automatically).
    await t.context.plannerChats.recordLiveTranscript(chat.id, {
      userText: 'Help me draft the nebula-migration rollback checklist.',
      modelText: 'Sure — step 1 is snapshot the Postgres primary before switching DNS.',
      turnComplete: { interrupted: false, durationMs: 420, inputTokens: 20, outputTokens: 30 },
    });
    await t.context.transcriptSearch.flushPendingLiveUpdates();

    // Searchable immediately via API without manual reindex.
    const res1 = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'nebula-migration' },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.headers['cache-control']).toBe('no-store');
    const body1 = res1.json() as TranscriptSearchResponse;
    expect(body1.mode).toBe('keyword');
    expect(body1.hits).toHaveLength(1);
    const hit1 = body1.hits[0]!;
    expect(hit1.kind).toBe('planner');
    expect(hit1.agent).toBe('planner');
    expect(hit1.agentDisplayName).toBe('Pocket Agent');
    expect(hit1.plannerChatId).toBe(chat.id);
    expect(hit1.plannerWorkspaceId).toBe(defaultWs.id);
    expect(hit1.plannerWorkspaceName).toBe(defaultWs.name);
    expect(hit1.title).toBe('Sprint Planning');
    expect(hit1.turnIndex).toBe(0);
    expect(hit1.score).toBeGreaterThan(0);
    expect(hit1.score).toBeLessThanOrEqual(1);
    expect(hit1.snippet).toContain('<mark>nebula</mark>');

    // Rename updates title_snapshot via `onChatTitleChanged`.
    t.context.plannerChats.rename(chat.id, 'Renamed Quartz Roadmap');
    await t.context.transcriptSearch.flushPendingLiveUpdates();

    const byNewTitle = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'Quartz' },
    });
    expect((byNewTitle.json() as TranscriptSearchResponse).hits).toHaveLength(1);
    expect((byNewTitle.json() as TranscriptSearchResponse).hits[0]!.title).toBe(
      'Renamed Quartz Roadmap',
    );

    // Clear history (`clearTranscriptEvents`) removes indexed entries cleanly.
    const clearRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/chats/${chat.id}/history`,
      headers: authHeaders(t.cookie),
    });
    expect(clearRes.statusCode).toBe(204);
    await t.context.transcriptSearch.flushPendingLiveUpdates();

    const afterClear = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: authHeaders(t.cookie),
      payload: { query: 'nebula-migration' },
    });
    expect((afterClear.json() as TranscriptSearchResponse).hits).toHaveLength(0);

    // Re-add a turn, verify indexed, then delete the chat -> removed from index.
    await t.context.plannerChats.recordLiveTranscript(chat.id, {
      userText: 'Check zircon-deployment health probes.',
      modelText: 'All readiness probes responded 200 OK.',
      turnComplete: { interrupted: false, durationMs: 100, inputTokens: 10, outputTokens: 10 },
    });
    await t.context.transcriptSearch.flushPendingLiveUpdates();
    const beforeDel = await t.context.transcriptSearch.search({
      query: 'zircon-deployment',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 20,
    });
    expect(beforeDel.hits).toHaveLength(1);

    const delRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/planner/chats/${chat.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(delRes.statusCode).toBe(204);
    await t.context.transcriptSearch.flushPendingLiveUpdates();

    const afterDel = await t.context.transcriptSearch.search({
      query: 'zircon-deployment',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 20,
    });
    expect(afterDel.hits).toHaveLength(0);
  });

  it('indexes all 6 sources cleanly: Claude (>60 uncapped, containment, skips probes/sidechain), Agy, Pi, Codex, Opencode, and Planner', async () => {
    const claudeDir = makeTempDir('pa-claude-proj-');
    const agyRoot = makeTempDir('pa-agy-root-');
    const agyBrainDir = path.join(agyRoot, 'brain');
    fs.mkdirSync(agyBrainDir, { recursive: true });
    const piSessionsDir = makeTempDir('pa-pi-sessions-');
    const outsideDir = makeTempDir('pa-outside-root-');

    const codexHistory = vi.fn(async (threadId: string): Promise<AgentEvent[]> => {
      if (threadId === 'codex-thread-1') {
        return [
          { kind: 'user_prompt', id: 'cx_u0', text: 'Optimize the codex-hyperion SQL planner.' },
          {
            kind: 'tool_use',
            id: 'cx_tu0',
            name: 'shell',
            input: { command: 'cargo bench --bench hyperion' },
            summary: 'Run cargo bench',
            filePath: null,
          },
          {
            kind: 'tool_result',
            id: 'cx_tr0',
            toolUseId: 'cx_tu0',
            content: 'RAW_CODEX_TOOL_RESULT_SECRET',
            truncated: false,
            isError: false,
          },
          { kind: 'text', id: 'cx_a0', text: 'Reduced join allocations by 42%.' },
        ];
      }
      return [];
    });

    const opencodeHistory = vi.fn(async (sessionId: string): Promise<AgentEvent[]> => {
      if (sessionId === 'oc-ses-1') {
        return [
          { kind: 'user_prompt', id: 'oc_u0', text: 'Refactor the opencode-solaris websocket loop.' },
          { kind: 'text', id: 'oc_a0', text: 'Replaced busy polling with event-driven backpressure.' },
        ];
      }
      return [];
    });

    const t = await createTestApp(
      {},
      undefined,
      new AgyTranscriptStore({ brainDir: agyBrainDir }),
      new PiTranscriptStore({ sessionsDir: piSessionsDir }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        conversationsProjectsDir: claudeDir,
        transcriptSearchOptions: {
          backfillThrottleMs: 0,
          isAgentBinaryAvailable: () => true,
          codexHistory,
          opencodeHistory,
        },
      },
    );
    cleanups.push(() => t.cleanup());

    // 1) Claude Code: write 65 real transcripts (> home screen limit 60) + 1 probe + 1 sidechain + 1 outside-root + 1 symlink escape
    for (let i = 0; i < 65; i++) {
      writeClaudeTranscript(claudeDir, t.projectDir, `claude-conv-${i}`, [
        {
          type: 'user',
          uuid: `u-${i}`,
          sessionId: `claude-conv-${i}`,
          cwd: t.projectDir,
          gitBranch: i === 64 ? 'feat/oldest-branch' : 'main',
          timestamp: new Date(1_750_000_000_000 + i * 1000).toISOString(),
          message: { role: 'user', content: `Claude task number ${i} with claude-common-token and unique_claude_idx_${i}` },
        },
        {
          type: 'assistant',
          uuid: `a-${i}`,
          sessionId: `claude-conv-${i}`,
          cwd: t.projectDir,
          timestamp: new Date(1_750_000_000_500 + i * 1000).toISOString(),
          message: {
            id: `msg-${i}`,
            content: [
              { type: 'thinking', thinking: `CLAUDE_THINKING_SECRET_${i}` },
              {
                type: 'tool_use',
                id: `tu-${i}`,
                name: 'Edit',
                input: { file_path: `src/module_${i}.ts`, old_string: 'a', new_string: 'b' },
              },
              { type: 'text', text: `Completed claude task ${i}.` },
            ],
          },
        },
        // Sidechain record in same transcript MUST be skipped.
        {
          type: 'user',
          isSidechain: true,
          uuid: `side-u-${i}`,
          sessionId: `claude-conv-${i}`,
          cwd: t.projectDir,
          message: { role: 'user', content: `CLAUDE_SIDECHAIN_SECRET_${i}` },
        },
      ]);
    }

    // localCommandOnly probe MUST be skipped.
    writeClaudeTranscript(claudeDir, t.projectDir, 'claude-probe-only', [
      {
        type: 'user',
        uuid: 'probe-u',
        sessionId: 'claude-probe-only',
        cwd: t.projectDir,
        message: { role: 'user', content: '<command-name>/usage</command-name><command-args>PROBE_ONLY_TOKEN</command-args>' },
      },
    ]);

    // Outside-root Claude transcript (even placed in a matching project folder!) MUST be skipped via resolveWorkspacePath.
    writeClaudeTranscript(claudeDir, t.projectDir, 'claude-outside-cwd', [
      {
        type: 'user',
        uuid: 'out-u',
        sessionId: 'claude-outside-cwd',
        cwd: outsideDir,
        message: { role: 'user', content: 'OUTSIDE_CLAUDE_SECRET_TOKEN' },
      },
      {
        type: 'assistant',
        uuid: 'out-a',
        sessionId: 'claude-outside-cwd',
        cwd: outsideDir,
        message: { id: 'out-m', content: [{ type: 'text', text: 'Outside reply' }] },
      },
    ]);

    // Symlink inside workspace root pointing outside workspace root MUST be skipped via fs.realpath containment.
    const symlinkEscape = path.join(t.projectDir, 'escape-link');
    fs.symlinkSync(outsideDir, symlinkEscape);
    writeClaudeTranscript(claudeDir, t.projectDir, 'claude-symlink-escape', [
      {
        type: 'user',
        uuid: 'sym-u',
        sessionId: 'claude-symlink-escape',
        cwd: symlinkEscape,
        message: { role: 'user', content: 'SYMLINK_ESCAPE_SECRET_TOKEN' },
      },
      {
        type: 'assistant',
        uuid: 'sym-a',
        sessionId: 'claude-symlink-escape',
        cwd: symlinkEscape,
        message: { id: 'sym-m', content: [{ type: 'text', text: 'Escaped reply' }] },
      },
    ]);

    // 2) Agy: one valid session inside workspace root with .pbtxt title, one outside workspace root.
    writeAgyTranscript(
      agyBrainDir,
      'agy-conv-valid-1234',
      [
        {
          type: 'USER_INPUT',
          timestamp: '2026-06-02T12:00:00.000Z',
          content: '<USER_REQUEST>\nBuild the agy-orion telemetry dashboard.\n</USER_REQUEST>',
        },
        {
          type: 'PLANNER_RESPONSE',
          timestamp: '2026-06-02T12:01:00.000Z',
          content: 'Created telemetry charts and metrics endpoint.',
        },
      ],
      'Orion Telemetry Dashboard',
    );
    insertSessionRow(t, {
      id: 'sess-agy-1',
      agent: 'agy',
      cwd: t.projectDir,
      agentSessionId: 'agy-conv-valid-1234',
      title: 'Fallback Agy Title',
    });

    writeAgyTranscript(agyBrainDir, 'agy-conv-outside-5678', [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\nOUTSIDE_AGY_SECRET_TOKEN\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: 'Outside agy reply.' },
    ]);
    insertSessionRow(t, {
      id: 'sess-agy-out',
      agent: 'agy',
      cwd: outsideDir,
      agentSessionId: 'agy-conv-outside-5678',
    });

    // 3) Pi: one inside workspace root, one outside workspace root.
    writePiTranscript(piSessionsDir, t.projectDir, 'pi-conv-1', [
      {
        timestamp: '2026-06-03T08:00:00.000Z',
        message: { role: 'user', content: 'Tune the pi-vega audio resampler.' },
      },
      {
        timestamp: '2026-06-03T08:00:05.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'PI_THINKING_SECRET' },
            { type: 'toolCall', id: 'pi-tc-1', name: 'bash', arguments: { command: 'pytest test_resampler.py' } },
            { type: 'text', text: 'Updated Hann window filter coefficients.' },
          ],
        },
      },
      {
        timestamp: '2026-06-03T08:00:06.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'pi-tc-1',
          content: [{ type: 'text', text: 'PI_RAW_TOOL_RESULT_SECRET' }],
        },
      },
    ]);
    writePiTranscript(piSessionsDir, outsideDir, 'pi-conv-out', [
      {
        timestamp: '2026-06-03T08:00:00.000Z',
        message: { role: 'user', content: 'OUTSIDE_PI_SECRET_TOKEN' },
      },
      {
        timestamp: '2026-06-03T08:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'No.' }] },
      },
    ]);

    // 4) Codex & Opencode historical sessions (inside vs outside workspace root).
    insertSessionRow(t, {
      id: 'sess-codex-1',
      agent: 'codex',
      cwd: t.projectDir,
      agentSessionId: 'codex-thread-1',
      title: 'Hyperion Planner',
    });
    insertSessionRow(t, {
      id: 'sess-codex-out',
      agent: 'codex',
      cwd: outsideDir,
      agentSessionId: 'codex-thread-out',
    });
    insertSessionRow(t, {
      id: 'sess-oc-1',
      agent: 'opencode',
      cwd: t.projectDir,
      agentSessionId: 'oc-ses-1',
      title: 'Solaris WebSocket',
    });

    // 5) Pocket Agent chat
    const paWs = t.context.plannerWorkspaces.list()[0]!;
    const paChat = t.context.plannerChats.create({ workspaceId: paWs.id, title: 'Lyra Notes' });
    await t.context.plannerChats.recordLiveTranscript(paChat.id, {
      userText: 'Summarize the planner-lyra launch checklist.',
      modelText: 'Checklist complete with rollback steps.',
      turnComplete: { interrupted: false, durationMs: 50, inputTokens: 5, outputTokens: 5 },
    });

    // Trigger full reindex + backfill via API.
    const reindexRes = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search/reindex',
      headers: authHeaders(t.cookie),
      payload: { mode: 'incremental' },
    });
    expect(reindexRes.statusCode).toBe(200);
    expect(reindexRes.headers['cache-control']).toBe('no-store');
    const reindexBody = reindexRes.json() as { ok: true; mode: string; status: TranscriptSearchStatus };
    expect(reindexBody.ok).toBe(true);
    // 65 claude + 1 agy + 1 pi + 1 codex + 1 opencode + 1 planner = 70 sources!
    expect(reindexBody.status.sourceCount).toBe(70);
    expect(reindexBody.status.backfill.completed).toBe(2);
    expect(reindexBody.status.backfill.pending).toBe(0);
    expect(reindexBody.status.backfill.failed).toBe(0);

    // Out-of-root Codex session was never fetched via RPC.
    expect(codexHistory).toHaveBeenCalledTimes(1);
    expect(codexHistory).toHaveBeenCalledWith('codex-thread-1');
    expect(opencodeHistory).toHaveBeenCalledTimes(1);
    expect(opencodeHistory).toHaveBeenCalledWith('oc-ses-1');

    const search = async (query: string) =>
      (
        await t.app.inject({
          method: 'POST',
          url: '/api/transcripts/search',
          headers: authHeaders(t.cookie),
          payload: { query },
        })
      ).json() as TranscriptSearchResponse;

    // Verify all 6 sources are searchable (including Claude #0 and #64 beyond 60-item limit).
    expect((await search('unique_claude_idx_0')).hits).toHaveLength(1);
    const claude64 = await search('unique_claude_idx_64');
    expect(claude64.hits).toHaveLength(1);
    expect(claude64.hits[0]!.gitBranch).toBe('feat/oldest-branch');
    expect(claude64.hits[0]!.toolSummary).toContain('Edit: src/module_64.ts');

    const agyHit = await search('agy-orion');
    expect(agyHit.hits).toHaveLength(1);
    expect(agyHit.hits[0]!.agent).toBe('agy');
    expect(agyHit.hits[0]!.title).toBe('Orion Telemetry Dashboard');

    const piHit = await search('pi-vega');
    expect(piHit.hits).toHaveLength(1);
    expect(piHit.hits[0]!.agent).toBe('pi');
    expect(piHit.hits[0]!.toolSummary).toContain('pytest test_resampler.py');

    const codexHit = await search('codex-hyperion');
    expect(codexHit.hits).toHaveLength(1);
    expect(codexHit.hits[0]!.agent).toBe('codex');
    expect(codexHit.hits[0]!.toolSummary).toContain('cargo bench --bench hyperion');

    const ocHit = await search('opencode-solaris');
    expect(ocHit.hits).toHaveLength(1);
    expect(ocHit.hits[0]!.agent).toBe('opencode');

    const paHit = await search('planner-lyra');
    expect(paHit.hits).toHaveLength(1);
    expect(paHit.hits[0]!.kind).toBe('planner');

    // Verify exclusions: probes, sidechains, thinking, tool_result bodies, out-of-root, symlink escapes.
    for (const forbidden of [
      'PROBE_ONLY_TOKEN',
      'CLAUDE_SIDECHAIN_SECRET_0',
      'CLAUDE_THINKING_SECRET_0',
      'OUTSIDE_CLAUDE_SECRET_TOKEN',
      'SYMLINK_ESCAPE_SECRET_TOKEN',
      'OUTSIDE_AGY_SECRET_TOKEN',
      'OUTSIDE_PI_SECRET_TOKEN',
      'PI_THINKING_SECRET',
      'PI_RAW_TOOL_RESULT_SECRET',
      'RAW_CODEX_TOOL_RESULT_SECRET',
    ]) {
      expect((await search(forbidden)).hits, `should exclude ${forbidden}`).toHaveLength(0);
    }
  });

  it('captures live Codex/Opencode turns directly from EventBuffer with zero RPCs, and tracks backfill availability, failure, and retry', async () => {
    let binaryAvailable = false;
    let ocAttempts = 0;

    const codexHistory = vi.fn(async (): Promise<AgentEvent[]> => [
      { kind: 'user_prompt', id: 'cx_hist_0', text: 'Historical codex-altair audit.' },
      { kind: 'text', id: 'cx_hist_1', text: 'Audit finished.' },
    ]);
    const opencodeHistory = vi.fn(async (): Promise<AgentEvent[]> => {
      ocAttempts++;
      if (ocAttempts === 1) {
        throw new Error('opencode daemon connection refused');
      }
      return [
        { kind: 'user_prompt', id: 'oc_hist_0', text: 'Historical opencode-sirius benchmark.' },
        { kind: 'text', id: 'oc_hist_1', text: 'Throughput doubled.' },
      ];
    });

    const t = await createTestApp(
      {},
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
      {
        transcriptSearchOptions: {
          backfillThrottleMs: 0,
          isAgentBinaryAvailable: () => binaryAvailable,
          codexHistory,
          opencodeHistory,
        },
      },
    );
    cleanups.push(() => t.cleanup());

    // 1) Live Codex turn capture directly from EventBuffer (zero RPCs).
    const liveBuf = new EventBuffer(64 * 1024);
    liveBuf.append({ kind: 'user_prompt', id: 'live_u0', text: 'Implement codex-live-capture indexing.' });
    liveBuf.append({
      kind: 'tool_use',
      id: 'live_tu0',
      name: 'bash',
      input: { command: 'pnpm test' },
      summary: 'Run pnpm test',
      filePath: null,
    });
    liveBuf.append({ kind: 'text', id: 'live_a0', text: 'Wired turn-end EventBuffer capture.' });
    liveBuf.append({
      kind: 'turn_complete',
      stopReason: 'end_turn',
      isError: false,
      numTurns: 1,
      durationMs: 120,
      costUsd: null,
      inputTokens: null,
      outputTokens: null,
      completedAt: 1_750_000_500_000,
    });

    const fakeLiveSession = Object.assign(new EventEmitter(), {
      id: 'live-codex-1',
      transport: 'structured' as const,
      agentSessionId: 'thread-live-capture',
      status: 'running' as const,
      busy: false,
      buffer: liveBuf,
      spec: {
        agent: 'codex',
        cwd: t.projectDir,
        title: 'Live Codex Session',
      },
      isAlive: () => true,
    });
    const origGet = t.context.sessions.get.bind(t.context.sessions);
    vi.spyOn(t.context.sessions, 'get').mockImplementation((id: string) =>
      id === 'live-codex-1' ? (fakeLiveSession as never) : origGet(id),
    );

    await t.context.transcriptSearch.indexLiveSession('live-codex-1');
    // Zero RPCs were made for the live session!
    expect(codexHistory).not.toHaveBeenCalled();

    const liveRes = await t.context.transcriptSearch.search({
      query: 'codex-live-capture',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 20,
    });
    expect(liveRes.hits).toHaveLength(1);
    expect(liveRes.hits[0]!.agent).toBe('codex');
    expect(liveRes.hits[0]!.conversationId).toBe('thread-live-capture');
    expect(liveRes.hits[0]!.toolSummary).toContain('pnpm test');

    // 2) Historical Codex & Opencode rows when binaries are NOT installed -> skipped (no RPCs).
    insertSessionRow(t, {
      id: 'old-codex',
      agent: 'codex',
      cwd: t.projectDir,
      agentSessionId: 'thread-old-altair',
    });
    insertSessionRow(t, {
      id: 'old-oc',
      agent: 'opencode',
      cwd: t.projectDir,
      agentSessionId: 'ses-old-sirius',
    });

    await t.context.transcriptSearch.reindex('backfill');
    expect(codexHistory).not.toHaveBeenCalled();
    expect(opencodeHistory).not.toHaveBeenCalled();
    const stUnavailable = t.context.transcriptSearch.getStatus();
    expect(stUnavailable.backfill.pending).toBe(2);
    expect(stUnavailable.backfill.failed).toBe(0);

    // 3) Binaries resolve now: Codex succeeds, Opencode fails on attempt 1 -> failure tracked.
    binaryAvailable = true;
    await t.context.transcriptSearch.runBackfillPass();
    expect(codexHistory).toHaveBeenCalledTimes(1);
    expect(opencodeHistory).toHaveBeenCalledTimes(1);

    const stAfterFirst = (
      await t.app.inject({
        method: 'GET',
        url: '/api/transcripts/search/status',
        headers: authHeaders(t.cookie),
      })
    ).json() as TranscriptSearchStatus;
    expect(stAfterFirst.backfill.pending).toBe(0);
    expect(stAfterFirst.backfill.failed).toBe(1);
    expect(stAfterFirst.backfill.completed).toBe(2); // live-codex + old-codex
    expect(stAfterFirst.backfill.lastError).toContain('opencode daemon connection refused');

    // 4) Explicit retry via POST /api/transcripts/search/reindex { mode: 'backfill' } -> Opencode succeeds!
    const retryRes = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search/reindex',
      headers: authHeaders(t.cookie),
      payload: { mode: 'backfill' },
    });
    expect(retryRes.statusCode).toBe(200);
    const retryStatus = (retryRes.json() as { status: TranscriptSearchStatus }).status;
    expect(retryStatus.backfill.failed).toBe(0);
    expect(retryStatus.backfill.pending).toBe(0);
    expect(retryStatus.backfill.completed).toBe(3);

    const ocHit = await t.context.transcriptSearch.search({
      query: 'opencode-sirius',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 20,
    });
    expect(ocHit.hits).toHaveLength(1);
    expect(ocHit.hits[0]!.agent).toBe('opencode');

    // 5) Busy live engine deferral: backfill yields while a live Codex turn is active.
    insertSessionRow(t, {
      id: 'busy-deferred-codex',
      agent: 'codex',
      cwd: t.projectDir,
      agentSessionId: 'thread-deferred-busy',
    });
    await t.context.transcriptSearch.discoverCodexOpencodeBackfill();
    const listSpy = vi.spyOn(t.context.sessions, 'list').mockReturnValue([
      {
        id: 'live-codex-busy',
        title: 'Busy Codex',
        agent: 'codex',
        agentDisplayName: 'Codex',
        cwd: t.projectDir,
        workspaceLabel: 'project',
        status: 'running',
        pid: 123,
        cols: 80,
        rows: 24,
        exitCode: null,
        exitSignal: null,
        createdAt: Date.now(),
        startedAt: Date.now(),
        endedAt: null,
        lastActivityAt: Date.now(),
        backend: 'direct',
        transport: 'structured',
        agentSessionId: 'thread-busy-now',
        busy: true,
        pendingPermissions: 0,
        skipPermissions: false,
        adopted: false,
        holderMode: 'direct',
      },
    ]);
    const callsBeforeBusy = codexHistory.mock.calls.length;
    await t.context.transcriptSearch.runBackfillPass();
    expect(codexHistory.mock.calls.length).toBe(callsBeforeBusy);
    expect(t.context.transcriptSearch.getStatus().backfill.pending).toBe(1);
    listSpy.mockRestore();
  });

  it('strictly never indexes PTY / shell / adopted terminal sessions', async () => {
    const t = await createTestApp();
    cleanups.push(() => t.cleanup());

    // Start a real shell terminal session and a non-shell terminal session.
    const shellRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: 'shell', cwd: t.projectDir, cols: 80, rows: 24 },
    });
    expect(shellRes.statusCode).toBe(201);
    const shellId = shellRes.json().id as string;

    const termRes = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: { agent: TEST_AGENT_ID, cwd: t.projectDir, cols: 80, rows: 24 },
    });
    expect(termRes.statusCode).toBe(201);
    const termId = termRes.json().id as string;

    // Also insert an adopted terminal row and a codex-in-terminal row in SQLite.
    insertSessionRow(t, {
      id: 'adopted-pane-1',
      agent: 'shell',
      cwd: t.projectDir,
      agentSessionId: 'fake-conv-adopted',
      transport: 'terminal',
      adoptTargetId: 'tmux:%1',
      title: 'PTY_ADOPTED_SECRET',
    });
    insertSessionRow(t, {
      id: 'codex-pty-1',
      agent: 'codex',
      cwd: t.projectDir,
      agentSessionId: 'fake-conv-pty-codex',
      transport: 'terminal',
      title: 'PTY_CODEX_SECRET',
    });

    await t.context.transcriptSearch.indexLiveSession(shellId);
    await t.context.transcriptSearch.indexLiveSession(termId);
    await t.context.transcriptSearch.syncAll();
    await t.context.transcriptSearch.runBackfillPass();

    t.context.sessions.terminate(shellId);
    t.context.sessions.terminate(termId);
    await t.context.transcriptSearch.flushPendingLiveUpdates();

    const sources = t.db.prepare('SELECT * FROM transcript_sources').all();
    const chunks = t.db.prepare('SELECT * FROM transcript_chunks').all();
    expect(sources).toHaveLength(0);
    expect(chunks).toHaveLength(0);
  });

  it('deduplicates multi-resume sessions and preserves indexed entries across pruneOldSessions', async () => {
    const claudeDir = makeTempDir('pa-dedupe-claude-');
    const agyRoot = makeTempDir('pa-dedupe-agy-');
    const agyBrainDir = path.join(agyRoot, 'brain');
    fs.mkdirSync(agyBrainDir, { recursive: true });

    const codexHistory = vi.fn(async (): Promise<AgentEvent[]> => [
      { kind: 'user_prompt', id: 'cx0', text: 'Persistent codex-phoenix refactor across resumes.' },
      { kind: 'text', id: 'cx1', text: 'Completed refactor.' },
    ]);

    const t = await createTestApp(
      {},
      undefined,
      new AgyTranscriptStore({ brainDir: agyBrainDir }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        conversationsProjectsDir: claudeDir,
        transcriptSearchOptions: {
          backfillThrottleMs: 0,
          isAgentBinaryAvailable: () => true,
          codexHistory,
        },
      },
    );
    cleanups.push(() => t.cleanup());

    // Same Claude conversation resumed 3 times (including a custom-claude provider variant).
    writeClaudeTranscript(claudeDir, t.projectDir, 'shared-claude-conv', [
      {
        type: 'user',
        uuid: 'u0',
        sessionId: 'shared-claude-conv',
        cwd: t.projectDir,
        message: { role: 'user', content: 'Multi-resume claude-aurora conversation.' },
      },
      {
        type: 'assistant',
        uuid: 'a0',
        sessionId: 'shared-claude-conv',
        cwd: t.projectDir,
        message: { id: 'm0', content: [{ type: 'text', text: 'Aurora reply.' }] },
      },
    ]);
    insertSessionRow(t, { id: 'cl-s1', agent: 'claude', cwd: t.projectDir, agentSessionId: 'shared-claude-conv', createdAt: 1000 });
    insertSessionRow(t, { id: 'cl-s2', agent: 'custom-claude:deepseek', cwd: t.projectDir, agentSessionId: 'shared-claude-conv', createdAt: 2000 });
    insertSessionRow(t, { id: 'cl-s3', agent: 'claude', cwd: t.projectDir, agentSessionId: 'shared-claude-conv', createdAt: 3000 });

    // Same Codex thread resumed twice.
    insertSessionRow(t, { id: 'cx-s1', agent: 'codex', cwd: t.projectDir, agentSessionId: 'shared-codex-thread', createdAt: 1500 });
    insertSessionRow(t, { id: 'cx-s2', agent: 'codex', cwd: t.projectDir, agentSessionId: 'shared-codex-thread', createdAt: 2500 });

    // Same Agy conversation resumed twice.
    writeAgyTranscript(agyBrainDir, 'shared-agy-conv-1234', [
      { type: 'USER_INPUT', content: '<USER_REQUEST>\nMulti-resume agy-cassiopeia task.\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: 'Cassiopeia complete.' },
    ]);
    insertSessionRow(t, { id: 'ag-s1', agent: 'agy', cwd: t.projectDir, agentSessionId: 'shared-agy-conv-1234', createdAt: 1200 });
    insertSessionRow(t, { id: 'ag-s2', agent: 'agy', cwd: t.projectDir, agentSessionId: 'shared-agy-conv-1234', createdAt: 2200 });

    // Extra recent dummy session so pruneOldSessions(db, 1) deletes all the above rows.
    insertSessionRow(t, { id: 'newest-keeper', agent: 'claude', cwd: t.projectDir, agentSessionId: null, createdAt: 999_999 });

    await t.context.transcriptSearch.reindex('incremental');

    // Deduplicated to exactly 1 source row per stable conversation identity (3 total).
    expect(
      t.db.prepare('SELECT source_key FROM transcript_sources ORDER BY source_key').all(),
    ).toEqual([
      { source_key: transcriptSourceKey('coding', 'agy', 'shared-agy-conv-1234') },
      { source_key: transcriptSourceKey('coding', 'claude', 'shared-claude-conv') },
      { source_key: transcriptSourceKey('coding', 'codex', 'shared-codex-thread') },
    ]);
    // Codex backfill ran only ONCE for the deduplicated thread!
    expect(codexHistory).toHaveBeenCalledTimes(1);

    // Prune all old sessions (keeping only `newest-keeper`).
    const pruned = pruneOldSessions(t.db, 1);
    expect(pruned).toBe(7);

    // Run another incremental sweep after pruning: every indexed source MUST survive!
    await t.context.transcriptSearch.syncAll();

    for (const term of ['claude-aurora', 'codex-phoenix', 'agy-cassiopeia']) {
      const res = await t.context.transcriptSearch.search({
        query: term,
        includeHidden: false,
        sort: 'relevance',
        groupByChat: true,
        limit: 20,
      });
      expect(res.hits, `${term} should survive pruneOldSessions`).toHaveLength(1);
    }
  });

  it('supports auth (cookie + pah_), filtering, groupByChat, sort, off mode, workspace removal, and writes zero raw query/snippet text to logs', async () => {
    const claudeDir = makeTempDir('pa-api-claude-');
    const logChunks: string[] = [];
    const loggerStream = new PassThrough();
    loggerStream.on('data', (chunk: Buffer) => {
      logChunks.push(chunk.toString('utf8'));
    });

    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      { conversationsProjectsDir: claudeDir },
    );
    cleanups.push(() => t.cleanup());

    // Create a second project directory inside workspaceRoot for cwd filter testing.
    const projectB = path.join(t.workspaceRoot, 'project-b');
    fs.mkdirSync(projectB, { recursive: true });

    const T1 = 1_750_000_000_000;
    const T2 = 1_750_100_000_000;
    const T3 = 1_750_200_000_000;

    // Chat 1 (Claude, projectDir, T1, 2 matching turns -> tests groupByChat + relevance boost).
    writeClaudeTranscript(claudeDir, t.projectDir, 'chat-multi-turn', [
      {
        type: 'user',
        uuid: 'mt-u0',
        sessionId: 'chat-multi-turn',
        cwd: t.projectDir,
        timestamp: new Date(T1).toISOString(),
        message: { role: 'user', content: 'SENSITIVE_SNIPPET_ALPHA quantum-zephyr quantum-zephyr quantum-zephyr tuning.' },
      },
      {
        type: 'assistant',
        uuid: 'mt-a0',
        sessionId: 'chat-multi-turn',
        cwd: t.projectDir,
        timestamp: new Date(T1 + 500).toISOString(),
        message: { id: 'mt-m0', content: [{ type: 'text', text: 'Tuned quantum-zephyr parameters.' }] },
      },
      {
        type: 'user',
        uuid: 'mt-u1',
        sessionId: 'chat-multi-turn',
        cwd: t.projectDir,
        timestamp: new Date(T1 + 1000).toISOString(),
        message: { role: 'user', content: 'Follow-up on quantum-zephyr latency.' },
      },
      {
        type: 'assistant',
        uuid: 'mt-a1',
        sessionId: 'chat-multi-turn',
        cwd: t.projectDir,
        timestamp: new Date(T1 + 1500).toISOString(),
        message: { id: 'mt-m1', content: [{ type: 'text', text: 'Second turn quantum-zephyr result.' }] },
      },
    ]);

    // Chat 2 (Claude, projectB, T3 -> more recent, single mention).
    writeClaudeTranscript(claudeDir, projectB, 'chat-project-b', [
      {
        type: 'user',
        uuid: 'pb-u0',
        sessionId: 'chat-project-b',
        cwd: projectB,
        timestamp: new Date(T3).toISOString(),
        message: { role: 'user', content: 'Mentioned quantum-zephyr once in project B.' },
      },
      {
        type: 'assistant',
        uuid: 'pb-a0',
        sessionId: 'chat-project-b',
        cwd: projectB,
        timestamp: new Date(T3 + 500).toISOString(),
        message: { id: 'pb-m0', content: [{ type: 'text', text: 'Noted in project B.' }] },
      },
    ]);

    // Chat 3 (Claude, hidden chat).
    writeClaudeTranscript(claudeDir, t.projectDir, 'chat-hidden-1', [
      {
        type: 'user',
        uuid: 'hid-u0',
        sessionId: 'chat-hidden-1',
        cwd: t.projectDir,
        timestamp: new Date(T2).toISOString(),
        message: { role: 'user', content: 'Hidden quantum-zephyr archive.' },
      },
      {
        type: 'assistant',
        uuid: 'hid-a0',
        sessionId: 'chat-hidden-1',
        cwd: t.projectDir,
        timestamp: new Date(T2 + 500).toISOString(),
        message: { id: 'hid-m0', content: [{ type: 'text', text: 'Archived.' }] },
      },
    ]);
    hideChat(t.db, 'chat-hidden-1');

    // Chat 4 (Pocket Agent in a second workspace, T2).
    const secondWs = await t.context.plannerWorkspaces.create(
      t.context.plannerWorkspacesRoot,
      'Research PA',
    );
    const paChat = t.context.plannerChats.create({ workspaceId: secondWs.id, title: 'PA Zephyr' });
    await t.context.plannerChats.recordLiveTranscript(paChat.id, {
      userText: 'Analyze quantum-zephyr architecture in Pocket Agent.',
      modelText: 'Analysis saved.',
      turnComplete: { interrupted: false, durationMs: 50, inputTokens: 10, outputTokens: 10 },
    });
    // Pin PA chunk's turn_at to T2 for deterministic date range testing.
    await t.context.transcriptSearch.reindex('incremental');
    t.db
      .prepare("UPDATE transcript_chunks SET turn_at = ? WHERE source_key = ?")
      .run(T2, transcriptSourceKey('planner', 'planner', paChat.id));
    t.db
      .prepare("UPDATE transcript_sources SET last_turn_at = ?, updated_at = ? WHERE source_key = ?")
      .run(T2, T2, transcriptSourceKey('planner', 'planner', paChat.id));

    // Auth checks: 401 unauthenticated, 200 with cookie, 200 with bound Hub `pah_` credential.
    const unauth = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      payload: { query: 'quantum-zephyr' },
    });
    expect(unauth.statusCode).toBe(401);

    const hub = t.context.hubCredentials.mint('Test Hub');
    const viaHub = await t.app.inject({
      method: 'POST',
      url: '/api/transcripts/search',
      headers: { authorization: `Bearer ${hub.token}` },
      payload: { query: 'quantum-zephyr' },
    });
    expect(viaHub.statusCode).toBe(200);
    expect(viaHub.headers['cache-control']).toBe('no-store');

    const postSearch = async (payload: Record<string, unknown>) =>
      t.app.inject({
        method: 'POST',
        url: '/api/transcripts/search',
        headers: authHeaders(t.cookie),
        payload,
      });

    // Default (includeHidden: false, groupByChat: true, sort: 'relevance'):
    // Returns 3 chats (chat-multi-turn, chat-project-b, paChat); excludes chat-hidden-1.
    const defRes = (await postSearch({ query: 'quantum-zephyr' })).json() as TranscriptSearchResponse;
    expect(defRes.hits).toHaveLength(3);
    expect(defRes.hits.some((h) => h.conversationId === 'chat-hidden-1')).toBe(false);
    const multiHit = defRes.hits.find((h) => h.conversationId === 'chat-multi-turn')!;
    expect(multiHit.additionalMatches).toBe(1);
    for (const h of defRes.hits) {
      expect(h.score).toBeGreaterThanOrEqual(0);
      expect(h.score).toBeLessThanOrEqual(1);
    }

    // groupByChat: false expands chat-multi-turn into 2 separate chunk hits with additionalMatches: 0.
    const ungrouped = (
      await postSearch({ query: 'quantum-zephyr', groupByChat: false })
    ).json() as TranscriptSearchResponse;
    expect(ungrouped.hits).toHaveLength(4);
    expect(ungrouped.hits.every((h) => h.additionalMatches === 0)).toBe(true);

    // includeHidden: true surfaces chat-hidden-1.
    const withHidden = (
      await postSearch({ query: 'quantum-zephyr', includeHidden: true })
    ).json() as TranscriptSearchResponse;
    expect(withHidden.hits).toHaveLength(4);
    expect(withHidden.hits.some((h) => h.conversationId === 'chat-hidden-1')).toBe(true);

    // sort: 'relevance' ranks higher-TF chat-multi-turn ahead of single-mention chat-project-b,
    // while sort: 'recent' puts T3 (chat-project-b) strictly first!
    expect(defRes.hits[0]!.conversationId).toBe('chat-multi-turn');
    const recent = (
      await postSearch({ query: 'quantum-zephyr', sort: 'recent' })
    ).json() as TranscriptSearchResponse;
    expect(recent.hits[0]!.conversationId).toBe('chat-project-b');

    // kind filter: 'planner' vs 'coding'
    const onlyPlanner = (
      await postSearch({ query: 'quantum-zephyr', kind: 'planner' })
    ).json() as TranscriptSearchResponse;
    expect(onlyPlanner.hits).toHaveLength(1);
    expect(onlyPlanner.hits[0]!.plannerChatId).toBe(paChat.id);

    const onlyCoding = (
      await postSearch({ query: 'quantum-zephyr', kind: 'coding' })
    ).json() as TranscriptSearchResponse;
    expect(onlyCoding.hits).toHaveLength(2);
    expect(onlyCoding.hits.every((h) => h.kind === 'coding')).toBe(true);

    // plannerWorkspaceId filter
    const byWs = (
      await postSearch({ query: 'quantum-zephyr', plannerWorkspaceId: secondWs.id })
    ).json() as TranscriptSearchResponse;
    expect(byWs.hits).toHaveLength(1);
    expect(byWs.hits[0]!.plannerWorkspaceName).toBe('Research PA');

    // agents filter
    const byAgent = (
      await postSearch({ query: 'quantum-zephyr', agents: ['planner'] })
    ).json() as TranscriptSearchResponse;
    expect(byAgent.hits).toHaveLength(1);
    expect(byAgent.hits[0]!.agent).toBe('planner');

    // cwd filter (matches only projectB, excludes projectDir & planner)
    const byCwd = (
      await postSearch({ query: 'quantum-zephyr', cwd: projectB })
    ).json() as TranscriptSearchResponse;
    expect(byCwd.hits).toHaveLength(1);
    expect(byCwd.hits[0]!.conversationId).toBe('chat-project-b');

    // cwd filter outside workspace roots -> 403
    const outsideDir = makeTempDir('pa-cwd-forbid-');
    const forbiddenCwd = await postSearch({ query: 'quantum-zephyr', cwd: outsideDir });
    expect(forbiddenCwd.statusCode).toBe(403);

    // dateFrom / dateTo filter: [T2 - 1000, T2 + 1000] matches only paChat (and hidden if includeHidden)
    const byDate = (
      await postSearch({ query: 'quantum-zephyr', dateFrom: T2 - 1000, dateTo: T2 + 1000 })
    ).json() as TranscriptSearchResponse;
    expect(byDate.hits).toHaveLength(1);
    expect(byDate.hits[0]!.plannerChatId).toBe(paChat.id);

    // Mode 'off' disables search cleanly.
    writeTranscriptSearchIndexMode(t.db, 'off');
    const offRes = (await postSearch({ query: 'quantum-zephyr' })).json() as TranscriptSearchResponse;
    expect(offRes.mode).toBe('disabled');
    expect(offRes.hits).toEqual([]);
    expect(offRes.status.state).toBe('disabled');
    writeTranscriptSearchIndexMode(t.db, 'keyword');

    // Removing the workspace root immediately filters out coding hits at query time.
    t.context.workspaces.remove(t.workspaceRoot);
    const afterRootRemoved = (
      await postSearch({ query: 'quantum-zephyr', kind: 'coding' })
    ).json() as TranscriptSearchResponse;
    expect(afterRootRemoved.hits).toHaveLength(0);

    // Privacy invariant: run a search with a unique sentinel query and verify
    // zero raw query text AND zero raw snippet text appear anywhere in server logs.
    await postSearch({ query: 'ULTRA_SECRET_QUERY_SENTINEL_998877' });
    const fullLogs = logChunks.join('');
    expect(fullLogs).not.toContain('ULTRA_SECRET_QUERY_SENTINEL_998877');
    expect(fullLogs).not.toContain('quantum-zephyr');
    expect(fullLogs).not.toContain('SENSITIVE_SNIPPET_ALPHA');
  });

  it('returns early matched turns outside the tail 400 events via GET /api/conversations/:id/history and GET /api/sessions/:id/history', async () => {
    const claudeDir = makeTempDir('pa-hist-claude-');
    const agyRoot = makeTempDir('pa-hist-agy-');
    const agyBrainDir = path.join(agyRoot, 'brain');
    fs.mkdirSync(agyBrainDir, { recursive: true });
    const piSessionsDir = makeTempDir('pa-hist-pi-');

    const t = await createTestApp(
      {},
      undefined,
      new AgyTranscriptStore({ brainDir: agyBrainDir }),
      new PiTranscriptStore({ sessionsDir: piSessionsDir }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { conversationsProjectsDir: claudeDir },
    );
    cleanups.push(() => t.cleanup());

    // 1) Long Claude conversation: 250 turns = 500 events (> 400 tail cap).
    const claudeLines: Record<string, unknown>[] = [];
    for (let i = 0; i < 250; i++) {
      claudeLines.push(
        {
          type: 'user',
          uuid: `cl_u_${i}`,
          sessionId: 'long-claude-conv',
          cwd: t.projectDir,
          message: { role: 'user', content: `Claude turn ${i}: ${i === 3 ? 'EARLY_NEEDLE_CLAUDE' : 'padding'}` },
        },
        {
          type: 'assistant',
          uuid: `cl_a_${i}`,
          sessionId: 'long-claude-conv',
          cwd: t.projectDir,
          message: { id: `cl_m_${i}`, content: [{ type: 'text', text: `Claude reply ${i}` }] },
        },
      );
    }
    writeClaudeTranscript(claudeDir, t.projectDir, 'long-claude-conv', claudeLines);

    // 2) Long Agy session: 250 turns = 500 events (> 400 tail cap).
    const agyLines: Record<string, unknown>[] = [];
    for (let i = 0; i < 250; i++) {
      agyLines.push(
        {
          type: 'USER_INPUT',
          content: `<USER_REQUEST>\nAgy turn ${i}: ${i === 4 ? 'EARLY_NEEDLE_AGY' : 'padding'}\n</USER_REQUEST>`,
        },
        {
          type: 'PLANNER_RESPONSE',
          content: `Agy reply ${i}`,
        },
      );
    }
    writeAgyTranscript(agyBrainDir, 'long-agy-conv-1234', agyLines);
    insertSessionRow(t, {
      id: 'sess-long-agy',
      agent: 'agy',
      cwd: t.projectDir,
      agentSessionId: 'long-agy-conv-1234',
      createdAt: 1000,
    });

    // 3) Long Pi session: 250 turns = 750 events (> 400 tail cap).
    const piMsgs: Array<{ timestamp: string; message: Record<string, unknown> }> = [];
    for (let i = 0; i < 250; i++) {
      piMsgs.push(
        {
          timestamp: new Date(1_750_000_000_000 + i * 2000).toISOString(),
          message: { role: 'user', content: `Pi turn ${i}: ${i === 5 ? 'EARLY_NEEDLE_PI' : 'padding'}` },
        },
        {
          timestamp: new Date(1_750_000_001_000 + i * 2000).toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: `Pi reply ${i}` }] },
        },
      );
    }
    writePiTranscript(piSessionsDir, t.projectDir, 'long-pi-conv', piMsgs);
    insertSessionRow(t, {
      id: 'sess-long-pi',
      agent: 'pi',
      cwd: t.projectDir,
      agentSessionId: 'long-pi-conv',
      createdAt: 2000,
    });

    await t.context.transcriptSearch.reindex('incremental');

    // Search for the early needles to obtain the exact `turnIndex` & `eventId`!
    const clSearch = await t.context.transcriptSearch.search({
      query: 'EARLY_NEEDLE_CLAUDE',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 5,
    });
    expect(clSearch.hits).toHaveLength(1);
    expect(clSearch.hits[0]!.turnIndex).toBe(3);
    expect(clSearch.hits[0]!.eventId).toBe('hist_cl_u_3');

    // Default /api/conversations/:id/history returns tail 400 -> drops Turn 3!
    const clDefault = await t.app.inject({
      method: 'GET',
      url: '/api/conversations/long-claude-conv/history',
      headers: authHeaders(t.cookie),
    });
    expect(clDefault.statusCode).toBe(200);
    const clDefaultEvents = clDefault.json().events as AgentEvent[];
    expect(clDefaultEvents).toHaveLength(400);
    expect(clDefaultEvents.some((e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_CLAUDE'))).toBe(false);

    // Jump-to-turn via aroundEventId returns Turn 3 inside a bounded window!
    const clByEvent = await t.app.inject({
      method: 'GET',
      url: `/api/conversations/long-claude-conv/history?aroundEventId=${encodeURIComponent(clSearch.hits[0]!.eventId!)}&maxEvents=60`,
      headers: authHeaders(t.cookie),
    });
    expect(clByEvent.statusCode).toBe(200);
    const clByEventEvents = clByEvent.json().events as AgentEvent[];
    expect(clByEventEvents).toHaveLength(60);
    expect(clByEventEvents.some((e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_CLAUDE'))).toBe(true);

    // Jump-to-turn via aroundTurnIndex returns Turn 3!
    const clByTurn = await t.app.inject({
      method: 'GET',
      url: '/api/conversations/long-claude-conv/history?aroundTurnIndex=3&maxEvents=40',
      headers: authHeaders(t.cookie),
    });
    expect(clByTurn.statusCode).toBe(200);
    const clByTurnEvents = clByTurn.json().events as AgentEvent[];
    expect(clByTurnEvents).toHaveLength(40);
    expect(clByTurnEvents.some((e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_CLAUDE'))).toBe(true);

    // all=1 returns all 500 events!
    const clAll = await t.app.inject({
      method: 'GET',
      url: '/api/conversations/long-claude-conv/history?all=1',
      headers: authHeaders(t.cookie),
    });
    expect((clAll.json().events as AgentEvent[])).toHaveLength(500);

    // Agy: GET /api/sessions/:id/history with aroundEventId & aroundTurnIndex
    const agySearch = await t.context.transcriptSearch.search({
      query: 'EARLY_NEEDLE_AGY',
      includeHidden: false,
      sort: 'relevance',
      groupByChat: true,
      limit: 5,
    });
    expect(agySearch.hits).toHaveLength(1);
    expect(agySearch.hits[0]!.turnIndex).toBe(4);

    const agyDefault = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-long-agy/history',
      headers: authHeaders(t.cookie),
    });
    expect((agyDefault.json().events as AgentEvent[])).toHaveLength(400);
    expect(
      (agyDefault.json().events as AgentEvent[]).some(
        (e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_AGY'),
      ),
    ).toBe(false);

    const agyByEvent = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/sess-long-agy/history?aroundEventId=${encodeURIComponent(agySearch.hits[0]!.eventId!)}`,
      headers: authHeaders(t.cookie),
    });
    expect(
      (agyByEvent.json().events as AgentEvent[]).some(
        (e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_AGY'),
      ),
    ).toBe(true);

    // Pi: GET /api/sessions/:id/history with aroundTurnIndex
    const piByTurn = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-long-pi/history?aroundTurnIndex=5&maxEvents=60',
      headers: authHeaders(t.cookie),
    });
    expect(piByTurn.statusCode).toBe(200);
    expect(
      (piByTurn.json().events as AgentEvent[]).some(
        (e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_PI'),
      ),
    ).toBe(true);

    // Even after pruning `sess-long-agy` from `sessions`, history window lookup
    // still resolves via `transcript_sources` fallback!
    insertSessionRow(t, { id: 'keeper-row', agent: 'claude', cwd: t.projectDir, agentSessionId: null, createdAt: 999_999 });
    pruneOldSessions(t.db, 1);
    const agyAfterPrune = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/sess-long-agy/history?aroundTurnIndex=4',
      headers: authHeaders(t.cookie),
    });
    expect(agyAfterPrune.statusCode).toBe(200);
    expect(agyAfterPrune.json().conversationId).toBe('long-agy-conv-1234');
    expect(
      (agyAfterPrune.json().events as AgentEvent[]).some(
        (e) => e.kind === 'user_prompt' && e.text.includes('EARLY_NEEDLE_AGY'),
      ),
    ).toBe(true);
  });
});
