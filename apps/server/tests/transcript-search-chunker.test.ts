import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@pocketagent/protocol';
import { MIGRATIONS, openDatabase } from '../src/db/index.js';
import {
  buildHighlightedSnippet,
  buildTranscriptFtsQuery,
  chunkTranscriptEvents,
  computeTranscriptChunkSha256,
  DEFAULT_CHUNK_MAX_CHARS,
  formatCompactToolUse,
  sliceEventsForWindow,
} from '../src/transcript-search/chunker.js';

describe('transcript-search turn chunker (Option A)', () => {
  it('combines user prompt + assistant reply + compact tool summary and excludes tool_result and thinking', () => {
    const events: AgentEvent[] = [
      {
        kind: 'session_started',
        agentSessionId: 'conv-1',
        model: 'claude-sonnet',
        cwd: '/repo',
        tools: ['Read', 'Edit', 'Bash'],
        permissionMode: 'default',
      },
      { kind: 'user_prompt', id: 'u-0', text: 'Investigate the cache invalidation bug in auth.' },
      {
        kind: 'thinking',
        id: 'think-0',
        text: 'SECRET_THINKING_CHAIN_OF_THOUGHT_DO_NOT_INDEX',
      },
      {
        kind: 'tool_use',
        id: 'tu-1',
        name: 'Read',
        input: { file_path: 'apps/server/src/auth/index.ts' },
        summary: 'Read index.ts',
        filePath: 'apps/server/src/auth/index.ts',
      },
      {
        kind: 'tool_result',
        id: 'tr-1',
        toolUseId: 'tu-1',
        content: 'RAW_TOOL_RESULT_SECRET_DUMP_LINE_1\nRAW_TOOL_RESULT_SECRET_DUMP_LINE_2',
        truncated: false,
        isError: false,
      },
      {
        kind: 'tool_use',
        id: 'tu-2',
        name: 'Edit',
        input: {
          file_path: 'apps/server/src/auth/index.ts',
          old_string: 'HUGE_OLD_DIFF_BODY_SHOULD_NOT_APPEAR',
          new_string: 'HUGE_NEW_DIFF_BODY_SHOULD_NOT_APPEAR',
        },
        summary: 'Edit index.ts',
        filePath: 'apps/server/src/auth/index.ts',
      },
      {
        kind: 'tool_use',
        id: 'tu-3',
        name: 'Bash',
        input: { command: 'pnpm exec vitest run apps/server/tests/auth.test.ts' },
        summary: 'Run pnpm exec vitest',
        filePath: null,
      },
      {
        kind: 'tool_result',
        id: 'tr-3',
        toolUseId: 'tu-3',
        content: 'RAW_TEST_STDOUT_DUMP_12345',
        truncated: false,
        isError: false,
      },
      {
        kind: 'text',
        id: 'a-0',
        text: 'Fixed the stale sliding-expiry check in auth/index.ts and verified auth tests pass.',
      },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: 1200,
        costUsd: 0.01,
        inputTokens: 100,
        outputTokens: 50,
        completedAt: 1_750_000_000_000,
      },
    ];

    const { turns, chunks } = chunkTranscriptEvents(events);
    expect(turns).toHaveLength(1);
    expect(chunks).toHaveLength(1);

    const chunk = chunks[0]!;
    expect(chunk.ordinal).toBe(0);
    expect(chunk.turnIndex).toBe(0);
    expect(chunk.eventId).toBe('u-0');
    expect(chunk.turnAt).toBe(1_750_000_000_000);

    // User prompt + assistant reply indexed in content
    expect(chunk.content).toContain('Investigate the cache invalidation bug in auth.');
    expect(chunk.content).toContain('Fixed the stale sliding-expiry check in auth/index.ts');

    // Compact tool summary indexed with tool names, file paths, and shell command
    expect(chunk.toolSummary).toContain('Read: apps/server/src/auth/index.ts');
    expect(chunk.toolSummary).toContain('Edit: apps/server/src/auth/index.ts');
    expect(chunk.toolSummary).toContain('Bash: pnpm exec vitest run apps/server/tests/auth.test.ts');

    // Raw tool_result bodies, diffs, and thinking blocks strictly excluded
    const combined = `${chunk.content}\n${chunk.toolSummary}`;
    expect(combined).not.toContain('SECRET_THINKING_CHAIN_OF_THOUGHT_DO_NOT_INDEX');
    expect(combined).not.toContain('RAW_TOOL_RESULT_SECRET_DUMP');
    expect(combined).not.toContain('RAW_TEST_STDOUT_DUMP_12345');
    expect(combined).not.toContain('HUGE_OLD_DIFF_BODY_SHOULD_NOT_APPEAR');
    expect(combined).not.toContain('HUGE_NEW_DIFF_BODY_SHOULD_NOT_APPEAR');
  });

  it('splits oversized turns cleanly at 3,200 chars while preserving turnIndex, eventId, and turnAt', () => {
    const paraA = `ParagraphAlpha ${'alpha '.repeat(350).trim()}`; // ~2,115 chars
    const paraB = `ParagraphBeta ${'beta '.repeat(350).trim()}`; // ~1,764 chars
    const paraC = `ParagraphGamma ${'gamma '.repeat(350).trim()}`; // ~2,115 chars
    const longReply = `${paraA}\n\n${paraB}\n\n${paraC}`;

    const events: AgentEvent[] = [
      { kind: 'user_prompt', id: 'prompt-long', text: 'Write a very detailed architecture explanation.' },
      {
        kind: 'tool_use',
        id: 'tu-read',
        name: 'Read',
        input: { file_path: 'docs/arch.md' },
        summary: 'Read arch.md',
        filePath: 'docs/arch.md',
      },
      { kind: 'text', id: 'reply-long', text: longReply },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: 500,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        completedAt: 1_750_000_123_000,
      },
    ];

    const { turns, chunks } = chunkTranscriptEvents(events);
    expect(turns).toHaveLength(1);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]!;
      expect(c.ordinal).toBe(i);
      expect(c.turnIndex).toBe(0);
      expect(c.eventId).toBe('prompt-long');
      expect(c.turnAt).toBe(1_750_000_123_000);
      expect(c.content.length).toBeLessThanOrEqual(DEFAULT_CHUNK_MAX_CHARS);
      expect(c.toolSummary).toContain('Read: docs/arch.md');
    }

    // All three paragraphs survive across the split chunks.
    const joined = chunks.map((c) => c.content).join('\n\n');
    expect(joined).toContain('ParagraphAlpha');
    expect(joined).toContain('ParagraphBeta');
    expect(joined).toContain('ParagraphGamma');
  });

  it('produces deterministic chunk_sha256 hashes that stay identical for earlier turns as conversations grow', () => {
    const turn0: AgentEvent[] = [
      { kind: 'user_prompt', id: 'u0', text: 'How do migrations work?' },
      { kind: 'text', id: 'a0', text: 'Migrations are appended to MIGRATIONS in db/index.ts.' },
    ];
    const turn1: AgentEvent[] = [
      { kind: 'user_prompt', id: 'u1', text: 'What about FTS5?' },
      { kind: 'text', id: 'a1', text: 'FTS5 virtual tables are kept in sync with AFTER triggers.' },
    ];

    const before = chunkTranscriptEvents(turn0);
    const after = chunkTranscriptEvents([...turn0, ...turn1]);

    expect(before.chunks).toHaveLength(1);
    expect(after.chunks).toHaveLength(2);
    expect(after.chunks[0]!.chunkSha256).toBe(before.chunks[0]!.chunkSha256);
    expect(after.chunks[0]!.chunkSha256).toBe(
      computeTranscriptChunkSha256(before.chunks[0]!.content, before.chunks[0]!.toolSummary),
    );
    expect(after.chunks[1]!.chunkSha256).not.toBe(after.chunks[0]!.chunkSha256);
    expect(after.chunks[1]!.turnIndex).toBe(1);
    expect(after.chunks[1]!.eventId).toBe('u1');
  });

  it('extracts tool names, file paths, commands, and queries cleanly in formatCompactToolUse', () => {
    expect(
      formatCompactToolUse({
        kind: 'tool_use',
        id: '1',
        name: 'exec_command',
        input: { command: 'git status\n&& pnpm test', cwd: '/repo' },
        summary: 'exec',
        filePath: null,
      }),
    ).toBe('exec_command: git status && pnpm test');

    expect(
      formatCompactToolUse({
        kind: 'tool_use',
        id: '2',
        name: 'Grep',
        input: { pattern: 'TRANSCRIPT_SEARCH_DDL' },
        summary: 'grep',
        filePath: null,
      }),
    ).toBe('Grep: TRANSCRIPT_SEARCH_DDL');
  });

  it('slices long event histories around aroundEventId, aroundTurnIndex, and all=true', () => {
    // 250 turns * 2 events = 500 events (> default 400 tail window).
    const events: AgentEvent[] = [];
    for (let t = 0; t < 250; t++) {
      events.push({ kind: 'user_prompt', id: `u_${t}`, text: `Turn ${t} prompt` });
      events.push({ kind: 'text', id: `a_${t}`, text: `Turn ${t} answer` });
    }

    // Default tail drops Turn 5.
    const defaultTail = sliceEventsForWindow(events);
    expect(defaultTail).toHaveLength(400);
    expect(defaultTail.some((e) => 'id' in e && e.id === 'u_5')).toBe(false);
    expect(defaultTail.some((e) => 'id' in e && e.id === 'u_249')).toBe(true);

    // aroundEventId recovers Turn 5 inside a bounded window.
    const byId = sliceEventsForWindow(events, { aroundEventId: 'u_5', maxEvents: 40 });
    expect(byId).toHaveLength(40);
    expect(byId.some((e) => 'id' in e && e.id === 'u_5')).toBe(true);
    expect(byId.some((e) => 'id' in e && e.id === 'a_5')).toBe(true);

    // aroundTurnIndex recovers Turn 10 inside a bounded window.
    const byTurn = sliceEventsForWindow(events, { aroundTurnIndex: 10, maxEvents: 30 });
    expect(byTurn).toHaveLength(30);
    expect(byTurn.some((e) => 'id' in e && e.id === 'u_10')).toBe(true);
    expect(byTurn.some((e) => 'id' in e && e.id === 'a_10')).toBe(true);

    // all=true returns all 500 events.
    const all = sliceEventsForWindow(events, { all: true });
    expect(all).toHaveLength(500);
    expect(all.some((e) => 'id' in e && e.id === 'u_0')).toBe(true);
    expect(all.some((e) => 'id' in e && e.id === 'a_249')).toBe(true);
  });

  it('builds safe FTS5 queries preserving hyphenated/snake_case identifiers and paths', () => {
    expect(buildTranscriptFtsQuery('nebula-migration')).toBe('"nebula migration"');
    expect(buildTranscriptFtsQuery('unique_claude_idx_0')).toBe('"unique claude idx 0"');
    expect(buildTranscriptFtsQuery('PA-321 auth/index.ts')).toBe('"PA 321" AND "auth index ts"');
    expect(buildTranscriptFtsQuery('NOT -secret OR (foo:bar)')).toBe(
      '"NOT" AND "secret" AND "OR" AND "foo bar"',
    );
    expect(buildTranscriptFtsQuery('   --- !!!   ')).toBeNull();
  });

  it('builds clean highlighted snippets and neutralizes untrusted <mark> tags', () => {
    const snippet = buildHighlightedSnippet(
      'User:\nFix the authentication middleware timeout bug.\n\nAssistant:\nPatched <mark>fake</mark> token refresh.',
      '',
      'authentication middleware',
    );
    expect(snippet).toContain('<mark>authentication middleware</mark>');
    expect(snippet).not.toContain('<mark>fake</mark>');

    // Falls back to toolSummary when query matched only a tool path/command.
    const toolSnippet = buildHighlightedSnippet(
      'User:\nRun the checks.\n\nAssistant:\nAll green.',
      'Bash: pnpm exec vitest run transcript-search.test.ts',
      'vitest',
    );
    expect(toolSnippet).toContain('<mark>vitest</mark>');
  });
});

describe('TRANSCRIPT_SEARCH_DDL schema & positional-migration repair', () => {
  it('repairs missing transcript search tables when schema_version is already at MIGRATIONS.length', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ts-ddl-'));
    const dbPath = path.join(dir, 'test.db');
    try {
      const seed = new Database(dbPath);
      seed.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
      // Run all migrations BEFORE the last (TRANSCRIPT_SEARCH_DDL) migration,
      // then bump schema_version to MIGRATIONS.length to simulate another branch's checkpoint.
      for (const m of MIGRATIONS.slice(0, -1)) {
        seed.exec(m);
      }
      seed.prepare('INSERT INTO schema_version (version) VALUES (?)').run(MIGRATIONS.length);
      seed.close();

      const repaired = openDatabase(dbPath);
      try {
        const tables = (
          repaired
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        expect(tables).toContain('transcript_sources');
        expect(tables).toContain('transcript_chunks');
        expect(tables).toContain('transcript_chunks_fts');
        expect(tables).toContain('transcript_chunk_embeddings');

        // Verify CASCADE delete fires AFTER DELETE trigger and clears FTS5 cleanly.
        repaired
          .prepare(
            `INSERT INTO transcript_sources
             (source_key, kind, agent, stable_id, title, updated_at, backfill_status)
             VALUES ('coding:claude:c1', 'coding', 'claude', 'c1', 'Test', 1000, 'ok')`,
          )
          .run();
        repaired
          .prepare(
            `INSERT INTO transcript_chunks
             (source_key, ordinal, turn_index, event_id, title_snapshot, tool_summary, content, chunk_sha256, turn_at, updated_at)
             VALUES ('coding:claude:c1', 0, 0, 'u0', 'Test', '', 'unique_fts_cascade_token', 'sha1', 1000, 1000)`,
          )
          .run();

        const beforeFts = repaired
          .prepare("SELECT rowid FROM transcript_chunks_fts WHERE transcript_chunks_fts MATCH 'unique_fts_cascade_token'")
          .all();
        expect(beforeFts).toHaveLength(1);

        repaired.prepare("DELETE FROM transcript_sources WHERE source_key = 'coding:claude:c1'").run();

        const afterFts = repaired
          .prepare("SELECT rowid FROM transcript_chunks_fts WHERE transcript_chunks_fts MATCH 'unique_fts_cascade_token'")
          .all();
        expect(afterFts).toHaveLength(0);
      } finally {
        repaired.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
