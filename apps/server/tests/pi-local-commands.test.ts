import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isNoContextSlashCommand,
  TERMINAL_ONLY_COMMANDS_BY_AGENT,
  type AgentEvent,
} from '@pocketagent/protocol';
import { createServerLocalCommandRegistry } from '../src/sessions/local-commands.js';
import { PiSession, type PiSessionSpec } from '../src/sessions/pi-session.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-pi-rpc.mjs',
);

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeSpec(
  cwd: string,
  overrides: Partial<PiSessionSpec> = {},
): PiSessionSpec {
  return {
    id: 'sess_pi_pa236',
    title: 'pi · project',
    agent: 'pi',
    agentDisplayName: 'pi',
    cwd,
    env: { ...(process.env as Record<string, string>) },
    workspaceLabel: 'project',
    eventBufferBytes: 1024 * 1024,
    createdAt: Date.now(),
    executablePath: FIXTURE,
    skipPermissions: true,
    ...overrides,
  };
}

function collect(session: PiSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.on('event', (_seq, event) => events.push(event));
  return events;
}

async function waitForPiStartup(events: AgentEvent[]): Promise<void> {
  await waitFor(() => events.some((e) => e.kind === 'commands_available'));
  await waitFor(() => events.some((e) => e.kind === 'models_available'));
  await waitFor(() => events.some((e) => e.kind === 'model_changed'));
  await waitFor(() => events.some((e) => e.kind === 'effort_changed'));
}

describe('PA-236 pi RPC-backed local slash commands', () => {
  let session: PiSession | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (session) {
      const active = session;
      session = null;
      active.terminate();
      await waitFor(() => active.pid === null, { timeout: 5000 }).catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });

  it('augments pi commands with RPC-backed built-ins, preserves extension/skill commands, and appends terminal-only entries', async () => {
    const cwd = makeTempDir('pa236-aug-');
    tempDirs.push(cwd);

    session = new PiSession(makeSpec(cwd));
    const events = collect(session);
    const registry = createServerLocalCommandRegistry();
    await session.start();
    await waitForPiStartup(events);

    const rawCmdEvent = events.find((e) => e.kind === 'commands_available');
    expect(rawCmdEvent?.kind).toBe('commands_available');
    const augmented = registry.augmentCommands(
      rawCmdEvent && rawCmdEvent.kind === 'commands_available' ? rawCmdEvent.commands : [],
      'pi',
      session,
    );

    // Every RPC-backed built-in is exposed with source: 'pocketagent'
    for (const name of ['model', 'thinking', 'compact', 'new', 'session', 'stats', 'export', 'copy']) {
      expect(augmented.find((c) => c.name === name)).toMatchObject({
        name,
        source: 'pocketagent',
      });
      // Passive note context must never be appended to local commands
      expect(isNoContextSlashCommand(`/${name}`)).toBe(true);
    }

    // Extension & skill commands returned by `get_commands` stay intact
    expect(augmented.find((c) => c.name === 'session-name')).toMatchObject({
      name: 'session-name',
      source: 'plugin',
    });
    expect(augmented.find((c) => c.name === 'skill:brave-search')).toMatchObject({
      name: 'skill:brave-search',
      source: 'skill',
    });

    // Terminal-only entries from TERMINAL_ONLY_COMMANDS_BY_AGENT.pi are present
    expect(TERMINAL_ONLY_COMMANDS_BY_AGENT.pi.map((c) => c.name)).toEqual(
      expect.arrayContaining(['settings', 'hotkeys', 'theme']),
    );
    for (const termOnly of ['settings', 'hotkeys', 'theme']) {
      expect(augmented.find((c) => c.name === termOnly)).toMatchObject({
        name: termOnly,
        availability: 'terminal-only',
      });
    }
  });

  it('backs /model, /thinking, /compact, /session, /stats, /export, /copy, and /new with pi RPCs', async () => {
    const cwd = makeTempDir('pa236-rpc-');
    tempDirs.push(cwd);
    const promptLog = path.join(cwd, 'prompts.log');

    session = new PiSession(
      makeSpec(cwd, {
        env: {
          ...(process.env as Record<string, string>),
          FAKE_PI_PROMPT_LOG: promptLog,
        },
      }),
    );
    const events = collect(session);
    const registry = createServerLocalCommandRegistry();
    await session.start();
    await waitForPiStartup(events);

    // 1. /model (bare lists available models; with arg calls set_model)
    events.length = 0;
    expect(await registry.execute(session, 'model', '')).toEqual({
      handled: true,
      command: 'model',
    });
    expect(
      events.some(
        (e) => e.kind === 'command_output' && e.text.includes('anthropic/claude-sonnet-4'),
      ),
    ).toBe(true);

    events.length = 0;
    expect(await registry.execute(session, 'model', 'anthropic/claude-sonnet-4')).toEqual({
      handled: true,
      command: 'model',
    });
    expect(
      events.some((e) => e.kind === 'model_changed' && e.model === 'anthropic/claude-sonnet-4'),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.kind === 'command_output' && e.text.includes('anthropic/claude-sonnet-4'),
      ),
    ).toBe(true);

    // 2. /thinking (bare inspects get_state + get_available_thinking_levels; arg calls set_thinking_level)
    events.length = 0;
    expect(await registry.execute(session, 'thinking', '')).toEqual({
      handled: true,
      command: 'thinking',
    });
    expect(
      events.some(
        (e) =>
          e.kind === 'command_output' &&
          e.text.includes('`high`') &&
          e.text.includes('`medium`'),
      ),
    ).toBe(true);

    events.length = 0;
    expect(await registry.execute(session, 'thinking', 'low')).toEqual({
      handled: true,
      command: 'thinking',
    });
    expect(events.some((e) => e.kind === 'effort_changed' && e.effort === 'low')).toBe(true);
    expect(
      events.some((e) => e.kind === 'command_output' && e.text.includes('`low`')),
    ).toBe(true);

    // Unsupported thinking level is rejected honestly without emitting effort_changed
    events.length = 0;
    expect(await registry.execute(session, 'thinking', 'turbo')).toEqual({
      handled: true,
      command: 'thinking',
    });
    expect(events.some((e) => e.kind === 'effort_changed')).toBe(false);
    expect(
      events.some((e) => e.kind === 'notice' && e.level === 'warn' && e.text.includes('turbo')),
    ).toBe(true);

    // 3. /compact -> calls `compact` RPC with optional customInstructions
    events.length = 0;
    expect(await registry.execute(session, 'compact', 'focus on tests')).toEqual({
      handled: true,
      command: 'compact',
    });
    expect(
      events.some(
        (e) =>
          e.kind === 'command_output' &&
          e.text.includes('42,000') &&
          e.text.includes('9,500') &&
          e.text.includes('focus on tests'),
      ),
    ).toBe(true);

    // Failed compaction surfaces an error notice
    events.length = 0;
    expect(await registry.execute(session, 'compact', 'FAIL')).toEqual({
      handled: true,
      command: 'compact',
    });
    expect(
      events.some(
        (e) =>
          e.kind === 'notice' &&
          e.level === 'error' &&
          e.text.includes('Nothing to compact'),
      ),
    ).toBe(true);

    // 4. /session -> get_state + get_session_stats
    events.length = 0;
    expect(await registry.execute(session, 'session', '')).toEqual({
      handled: true,
      command: 'session',
    });
    const sessionOut = events.find((e) => e.kind === 'command_output');
    expect(sessionOut?.kind).toBe('command_output');
    if (sessionOut?.kind === 'command_output') {
      expect(sessionOut.text).toContain('anthropic/claude-sonnet-4');
      expect(sessionOut.text).toContain('`low`');
      expect(sessionOut.text).toContain('2,000 total');
      expect(sessionOut.text).toContain('$0.0125');
    }

    // 5. /stats -> get_session_stats
    events.length = 0;
    expect(await registry.execute(session, 'stats', '')).toEqual({
      handled: true,
      command: 'stats',
    });
    const statsOut = events.find((e) => e.kind === 'command_output');
    expect(statsOut?.kind).toBe('command_output');
    if (statsOut?.kind === 'command_output') {
      expect(statsOut.text).toContain('pi Session Stats');
      expect(statsOut.text).toContain('1,200 in');
      expect(statsOut.text).toContain('Context window: 2,000 / 1,000,000');
      expect(statsOut.text).toContain('$0.0125');
    }

    // 6. /export -> export_html written under <cwd>/.pocketagent/attachments/
    events.length = 0;
    expect(await registry.execute(session, 'export', 'my-report')).toEqual({
      handled: true,
      command: 'export',
    });
    const exportOut = events.find((e) => e.kind === 'command_output');
    expect(exportOut?.kind).toBe('command_output');
    if (exportOut?.kind === 'command_output') {
      expect(exportOut.text).toContain('.pocketagent/attachments/my-report_');
      expect(exportOut.text).toContain('.html');
      expect(exportOut.text).toContain('/api/sessions/sess_pi_pa236/attachments/file?name=');
    }
    const attachDir = path.join(cwd, '.pocketagent', 'attachments');
    const files = fs.readdirSync(attachDir).filter((f) => f.endsWith('.html'));
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(attachDir, files[0]!), 'utf8')).toContain('<!DOCTYPE html>');
    expect(fs.existsSync(path.join(cwd, '.pocketagent', '.gitignore'))).toBe(true);

    // 7. /copy -> get_last_assistant_text
    events.length = 0;
    expect(await registry.execute(session, 'copy', '')).toEqual({
      handled: true,
      command: 'copy',
    });
    expect(
      events.some(
        (e) => e.kind === 'command_output' && e.text === 'Default synthetic assistant reply.',
      ),
    ).toBe(true);

    // 8. /new -> new_session RPC updates agentSessionId and emits session_started
    const prevSessionId = session.agentSessionId;
    events.length = 0;
    expect(await registry.execute(session, 'new', '')).toEqual({
      handled: true,
      command: 'new',
    });
    expect(session.agentSessionId).not.toBe(prevSessionId);
    expect(
      events.some(
        (e) => e.kind === 'session_started' && e.agentSessionId === session!.agentSessionId,
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.kind === 'command_output' && e.text.includes(session!.agentSessionId!),
      ),
    ).toBe(true);

    // After /new, /copy reports no assistant reply yet
    events.length = 0;
    expect(await registry.execute(session, 'copy', '')).toEqual({
      handled: true,
      command: 'copy',
    });
    expect(
      events.some(
        (e) => e.kind === 'command_output' && e.text.includes('No assistant reply'),
      ),
    ).toBe(true);

    // ZERO `prompt` RPCs were ever sent to pi during any of the local commands above!
    expect(fs.existsSync(promptLog)).toBe(false);
  });

  it('guarantees typing any built-in or terminal-only command never reaches pi prompt RPC (registry OR direct prompt)', async () => {
    const cwd = makeTempDir('pa236-guard-');
    tempDirs.push(cwd);
    const promptLog = path.join(cwd, 'prompts.log');

    session = new PiSession(
      makeSpec(cwd, {
        env: {
          ...(process.env as Record<string, string>),
          FAKE_PI_PROMPT_LOG: promptLog,
        },
      }),
    );
    const events = collect(session);
    const registry = createServerLocalCommandRegistry();
    await session.start();
    await waitForPiStartup(events);

    // ServerLocalCommandRegistry matches all 8 RPC-backed commands before promptQueue.submit
    for (const cmd of ['/model', '/thinking high', '/compact', '/new', '/session', '/stats', '/export', '/copy']) {
      expect(registry.matchPromptText(cmd, 'pi', session)).not.toBeNull();
    }

    // Even if `session.prompt(...)` is called directly, none of these (nor terminal-only
    // `/settings`, `/hotkeys`, `/theme`) may ever produce `user_prompt` or hit pi's `prompt` RPC.
    events.length = 0;
    for (const cmd of [
      '/model',
      '/thinking low',
      '/compact',
      '/session',
      '/stats',
      '/export',
      '/copy',
      '/settings',
      '/hotkeys',
      '/theme',
    ]) {
      expect(session.prompt(cmd)).toBe(true);
    }

    await waitFor(
      () =>
        events.filter((e) => e.kind === 'command_output' || e.kind === 'notice').length >= 10,
    );
    expect(events.some((e) => e.kind === 'user_prompt')).toBe(false);
    expect(fs.existsSync(promptLog)).toBe(false);

    // Meanwhile, an extension command advertised by `get_commands` (e.g. `/session-name`)
    // is NOT intercepted and DOES pass through to pi's `prompt` RPC normally.
    expect(registry.matchPromptText('/session-name my-work', 'pi', session)).toBeNull();
    events.length = 0;
    expect(session.prompt('/session-name my-work')).toBe(true);
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    expect(events.some((e) => e.kind === 'user_prompt' && e.text === '/session-name my-work')).toBe(
      true,
    );
    expect(fs.readFileSync(promptLog, 'utf8')).toContain('/session-name my-work');
  });

  it('refuses HTML export when .pocketagent is a symlink pointing outside cwd', async () => {
    const cwd = makeTempDir('pa236-sym-');
    const outside = makeTempDir('pa236-outside-');
    tempDirs.push(cwd, outside);
    fs.symlinkSync(outside, path.join(cwd, '.pocketagent'));

    session = new PiSession(makeSpec(cwd));
    const events = collect(session);
    await session.start();
    await waitForPiStartup(events);

    const res = await session.exportHtml('evil');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('not a plain directory');
    }
    expect(fs.readdirSync(outside)).toHaveLength(0);
  });

  it('reports extension cancellation cleanly on /new', async () => {
    const cwd = makeTempDir('pa236-cancel-');
    tempDirs.push(cwd);

    session = new PiSession(
      makeSpec(cwd, {
        env: {
          ...(process.env as Record<string, string>),
          FAKE_PI_CANCEL_NEW_SESSION: '1',
        },
      }),
    );
    const events = collect(session);
    const registry = createServerLocalCommandRegistry();
    await session.start();
    await waitForPiStartup(events);

    const beforeId = session.agentSessionId;
    events.length = 0;
    await registry.execute(session, 'new', '');
    expect(session.agentSessionId).toBe(beforeId);
    expect(
      events.some((e) => e.kind === 'notice' && e.level === 'info' && e.text.includes('cancelled')),
    ).toBe(true);
  });
});

describe('PA-236 HTTP routes: POST /api/sessions/:id/export & GET /api/sessions/:id/attachments/file', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('exports pi HTML into .pocketagent/attachments/ and serves it as a sandboxed attachment download', async () => {
    t = await createTestApp({ POCKETAGENT_PI_BIN: FIXTURE });

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: authHeaders(t.cookie),
      payload: {
        agent: 'pi',
        cwd: t.projectDir,
        cols: 80,
        rows: 24,
        transport: 'structured',
      },
    });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().id as string;

    // Export HTML via POST /api/sessions/:id/export
    const exp = await t.app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/export`,
      headers: authHeaders(t.cookie),
      payload: { filename: 'release-notes' },
    });
    expect(exp.statusCode).toBe(200);
    const expBody = exp.json() as { filename: string; relPath: string; size: number };
    expect(expBody.filename).toMatch(/^release-notes_\d{8}-\d{6}_[0-9a-f]{4}\.html$/);
    expect(expBody.relPath).toBe(`.pocketagent/attachments/${expBody.filename}`);
    expect(expBody.size).toBeGreaterThan(20);

    // Download via GET /api/sessions/:id/attachments/file
    const dl = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/attachments/file?name=${encodeURIComponent(expBody.filename)}`,
      headers: authHeaders(t.cookie),
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toContain('text/html');
    expect(dl.headers['content-disposition']).toBe(
      `attachment; filename="${encodeURIComponent(expBody.filename)}"`,
    );
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect(dl.headers['content-security-policy']).toContain('sandbox');
    expect(dl.body).toContain('<!DOCTYPE html>');

    // Reject path traversal and non-HTML files
    const trav = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/attachments/file?name=${encodeURIComponent('../../etc/passwd')}`,
      headers: authHeaders(t.cookie),
    });
    expect(trav.statusCode).toBe(400);

    fs.writeFileSync(path.join(t.projectDir, '.pocketagent', 'attachments', 'secret.txt'), 'secret');
    const nonHtml = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/attachments/file?name=secret.txt`,
      headers: authHeaders(t.cookie),
    });
    expect(nonHtml.statusCode).toBe(403);

    // Reject symlinked HTML file inside attachments dir
    const outsideFile = path.join(t.workspaceRoot, 'outside.html');
    fs.writeFileSync(outsideFile, '<html>outside</html>');
    fs.symlinkSync(
      outsideFile,
      path.join(t.projectDir, '.pocketagent', 'attachments', 'escape.html'),
    );
    const sym = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${sessionId}/attachments/file?name=escape.html`,
      headers: authHeaders(t.cookie),
    });
    expect(sym.statusCode).toBe(403);
  });
});
