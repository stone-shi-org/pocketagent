import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS,
  TERMINAL_ONLY_COMMANDS_BY_AGENT,
  type AgentEvent,
} from '@pocketagent/protocol';
import { CodexServerManager } from '../src/sessions/codex-server.js';
import { CODEX_INIT_PROMPT, CodexSession, type CodexSessionSpec } from '../src/sessions/codex-session.js';
import { createServerLocalCommandRegistry } from '../src/sessions/local-commands.js';
import { waitFor } from './helpers.js';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-codex-app-server.mjs',
);

function makeServer(extraEnv: Record<string, string> = {}): CodexServerManager {
  return new CodexServerManager({
    executablePath: FIXTURE,
    env: { ...process.env, ...extraEnv },
    cwd: process.cwd(),
  });
}

function makeSpec(overrides: Partial<CodexSessionSpec> = {}): CodexSessionSpec {
  return {
    id: 'sess_1',
    title: 'Codex · project',
    agent: 'codex',
    agentDisplayName: 'Codex',
    cwd: process.cwd(),
    workspaceLabel: 'project',
    eventBufferBytes: 1024 * 1024,
    createdAt: Date.now(),
    ...overrides,
  };
}

function collect(session: CodexSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.on('event', (_seq, event) => events.push(event));
  return events;
}

describe('CodexServerManager', () => {
  let server: CodexServerManager | null = null;
  afterEach(() => {
    server?.dispose();
    server = null;
  });

  it('spawns the fixture and completes the initialize handshake', async () => {
    server = makeServer();
    await expect(server.ensureStarted()).resolves.toBeUndefined();
  });

  it('reuses the same process across multiple ensureStarted calls', async () => {
    server = makeServer();
    await server.ensureStarted();
    const first = await server.sendRequest('thread/start', { cwd: '/tmp' });
    await server.ensureStarted();
    const second = await server.sendRequest('thread/start', { cwd: '/tmp' });
    expect(first).not.toEqual(second); // Two independent threads, same process.
  });

  it('emits "crashed" when the process dies after startup', async () => {
    server = makeServer();
    await server.ensureStarted();
    const crashed = new Promise<void>((resolve) => server?.once('crashed', resolve));
    // @ts-expect-error -- reaching in for the test only; there is no public accessor for this.
    const pid = server['child']?.pid;
    expect(pid).toBeTypeOf('number');
    process.kill(pid, 'SIGKILL');
    await crashed;
  });
});

describe('CodexSession', () => {
  let server: CodexServerManager | null = null;
  let session: CodexSession | null = null;

  afterEach(() => {
    session?.terminate();
    server?.dispose();
    session = null;
    server = null;
  });

  it('starts a thread on start() and emits session_started immediately', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    expect(session.status).toBe('running');
    expect(session.agentSessionId).toMatch(/^thread_test/);
  });

  it('stores and returns derivedTitle via setDerivedTitle without mutating spec.title (PA-164)', () => {
    server = makeServer();
    session = new CodexSession(makeSpec({ title: 'Codex · project' }), server);
    expect(session.derivedTitle).toBeNull();

    session.setDerivedTitle('Derived Codex Thread Title');
    expect(session.derivedTitle).toBe('Derived Codex Thread Title');
    expect(session.spec.title).toBe('Codex · project');
  });

  it('reports the real starting model from thread/start, not a hardcoded null', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    const events = collect(session);
    await session.start();

    expect(events.find((e) => e.kind === 'session_started')).toMatchObject({ model: 'gpt-5.6-terra' });
  });

  it('backfills prior conversation from thread/resume when resuming, before start() resolves', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec({ resumeAgentSessionId: 'thread_existing' }), server);
    const events = collect(session);
    await session.start();

    // Awaited inside start() — no waitFor needed, unlike fetchInitialModels
    // (the only fire-and-forget call this start() also kicks off).
    expect(events.find((e) => e.kind === 'user_prompt')).toMatchObject({ text: 'what does this repo do?' });
    expect(events.find((e) => e.kind === 'text')).toMatchObject({
      text: 'It is a remote-control server for coding agents.',
    });
    expect(events.find((e) => e.kind === 'turn_complete')).toMatchObject({ stopReason: null, isError: false });
    expect(session.busy).toBe(false);
  });

  it('does not backfill history for a brand-new thread with nothing to resume', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    const events = collect(session);
    await session.start();

    expect(events.some((e) => e.kind === 'user_prompt')).toBe(false);
  });

  it('runs one turn end to end: user_prompt, tool_use/result, text, turn_complete with usage', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    expect(session.prompt('hello')).toBe(true);
    expect(session.busy).toBe(true);
    expect(events[0]).toMatchObject({ kind: 'user_prompt', text: 'hello' });

    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

    expect(events.find((e) => e.kind === 'tool_use')).toMatchObject({ name: 'commandExecution', summary: 'Run echo hi' });
    expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({ content: 'hi\n', isError: false });
    expect(events.find((e) => e.kind === 'text')).toMatchObject({ text: 'echo: hello' });
    expect(events.find((e) => e.kind === 'turn_complete')).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    await waitFor(() => session?.busy === false);
  });

  it('surfaces a real approval request and only completes after it is replied to', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    session.prompt('NEEDS_PERMISSION');
    await waitFor(() => events.some((e) => e.kind === 'permission_request'));
    expect(session.pendingPermissions()).toHaveLength(1);

    // Genuinely blocked on this, same contract as opencode's permission gate.
    await new Promise((r) => setTimeout(r, 50));
    expect(events.some((e) => e.kind === 'turn_complete')).toBe(false);

    const request = events.find((e) => e.kind === 'permission_request');
    expect(session.resolvePermission(request!.id, 'allow')).toBe(true);
    expect(session.pendingPermissions()).toHaveLength(0);

    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    expect(events.some((e) => e.kind === 'tool_result' && !e.isError)).toBe(true);
  });

  it('surfaces a decline as an error tool_result instead of completing the command', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    session.prompt('NEEDS_PERMISSION');
    await waitFor(() => events.some((e) => e.kind === 'permission_request'));
    const request = events.find((e) => e.kind === 'permission_request');
    session.resolvePermission(request!.id, 'deny');

    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({ isError: true, content: 'declined' });
  });

  it('auto-bypasses approvals when skipPermissions is set, never surfacing them', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec({ skipPermissions: true }), server);
    await session.start();
    const events = collect(session);

    session.prompt('NEEDS_PERMISSION');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

    expect(events.some((e) => e.kind === 'permission_request')).toBe(false);
    expect(events.find((e) => e.kind === 'tool_result')).toMatchObject({ isError: false });
  });

  it('drains pending approvals once the global bypass switch is turned on', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    session.prompt('NEEDS_PERMISSION');
    await waitFor(() => events.some((e) => e.kind === 'permission_request'));

    await session.applyGlobalSkipPermissions(true);
    expect(session.pendingPermissions()).toHaveLength(0);
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
  });

  it('interrupt() aborts an in-flight turn without ending the session', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    session.prompt('SLOW');
    await waitFor(() => events.some((e) => e.kind === 'tool_use'));

    await session.interrupt();
    await waitFor(() => events.some((e) => e.kind === 'notice' && e.text === 'Interrupted.'));

    expect(session.isAlive()).toBe(true);
    expect(events.some((e) => e.kind === 'turn_complete')).toBe(false);
  });

  it('interrupt() with no live turn says so instead of sending a stale id', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    // Let a full turn run to completion, then interrupt: the captured turn id is
    // cleared on `turn_complete`, so there is no live turn left to target. The
    // fixture rejects any `turn/interrupt` missing its `turnId`, so if this test
    // regressed to sending a stale/absent id it would surface as "Interrupt
    // failed" rather than the clean notice below.
    session.prompt('hello');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

    await session.interrupt();
    expect(events.some((e) => e.kind === 'notice' && e.text === 'Nothing to interrupt.')).toBe(true);
    expect(events.some((e) => e.kind === 'notice' && /Interrupt failed/.test(e.text))).toBe(false);
  });

  it('surfaces a thread error as a notice instead of crashing the session', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    session.prompt('FAIL');
    await waitFor(() => events.some((e) => e.kind === 'notice' && e.level === 'error'));

    expect(session.isAlive()).toBe(true);
    expect(events.find((e) => e.kind === 'notice')).toMatchObject({ text: 'simulated failure' });
  });

  it('terminate() marks the session killed and refuses further prompts', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();

    session.terminate();
    expect(session.status).toBe('killed');
    expect(session.isAlive()).toBe(false);
    expect(session.prompt('too late')).toBe(false);
  });

  it('markServerCrashed ends the session and clears pending approvals', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    await session.start();
    const events = collect(session);

    session.prompt('NEEDS_PERMISSION');
    await waitFor(() => events.some((e) => e.kind === 'permission_request'));

    let exited = false;
    session.on('exit', () => (exited = true));
    session.markServerCrashed();

    expect(session.status).toBe('error');
    expect(session.isAlive()).toBe(false);
    expect(session.pendingPermissions()).toHaveLength(0);
    expect(exited).toBe(true);
  });

  it('emits commands_available with the hand-mapped slash-command table right after session_started', async () => {
    server = makeServer();
    session = new CodexSession(makeSpec(), server);
    const events = collect(session);
    await session.start();

    const commandsEvent = events.find((e) => e.kind === 'commands_available');
    expect(commandsEvent?.kind).toBe('commands_available');
    const names = commandsEvent && commandsEvent.kind === 'commands_available' ? commandsEvent.commands.map((c) => c.name) : [];
    expect(names).toEqual(
      expect.arrayContaining(['status', 'model', 'skills', 'hooks', 'mcp', 'permissions', 'ps', 'usage', 'plugins', 'compact', 'rename', 'review', 'goal', 'memories', 'archive', 'delete', 'logout']),
    );
    // Deliberately excluded: pure TUI/composer settings and multi-session
    // navigation commands — see `dispatchSlashCommand`'s doc comment.
    expect(names).not.toEqual(expect.arrayContaining(['vim', 'theme', 'exit', 'new', 'resume']));
  });

  describe('model/effort switching', () => {
    it('fetches the model catalog at start via model/list', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      const events = collect(session);
      await session.start();

      await waitFor(() => events.some((e) => e.kind === 'models_available'));
      expect(events.find((e) => e.kind === 'models_available')).toEqual({
        kind: 'models_available',
        models: [
          {
            value: 'gpt-5.6-terra',
            displayName: 'GPT-5.6 Terra',
            description: 'General purpose',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'high'],
          },
          {
            value: 'gpt-5.6-fast',
            displayName: 'GPT-5.6 Fast',
            description: 'Faster, less thorough',
            supportsEffort: false,
            supportedEffortLevels: [],
          },
        ],
      });
    });

    it('switches model via thread/settings/update and confirms with model_changed', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      const events = collect(session);
      await session.start();
      // fetchInitialModels() is fire-and-forget from start(); wait for it to
      // land so it does not race into `events` alongside this call's own.
      await waitFor(() => events.some((e) => e.kind === 'models_available'));
      events.length = 0;

      await session.setModel('gpt-5.6-fast');

      expect(events).toEqual([{ kind: 'model_changed', model: 'gpt-5.6-fast' }]);
    });

    it('switches effort via the same RPC and confirms with effort_changed', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      const events = collect(session);
      await session.start();
      await waitFor(() => events.some((e) => e.kind === 'models_available'));
      events.length = 0;

      await session.setEffort('high');

      expect(events).toEqual([{ kind: 'effort_changed', effort: 'high' }]);
    });

    it('reports a notice instead of throwing when the underlying RPC fails', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      await session.setModel('FAIL');
      const modelNotice = events.find((e) => e.kind === 'notice');
      expect(modelNotice).toMatchObject({ kind: 'notice', level: 'warn' });
      expect((modelNotice as { text: string }).text).toContain('simulated settings-update failure');
      expect(events.some((e) => e.kind === 'model_changed')).toBe(false);

      events.length = 0;
      await session.setEffort('FAIL');
      const effortNotice = events.find((e) => e.kind === 'notice');
      expect(effortNotice).toMatchObject({ kind: 'notice', level: 'warn' });
      expect(events.some((e) => e.kind === 'effort_changed')).toBe(false);
    });

    it('is a no-op on a session that has already ended', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      session.terminate();
      const events = collect(session);

      await session.setModel('gpt-5.6-fast');
      await session.setEffort('high');
      expect(events).toEqual([]);
    });
  });

  describe('slash commands', () => {
    it('/status resolves via thread/read without touching turn/start, as a command_output', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      expect(session.prompt('/status')).toBe(true);
      expect(events[0]).toMatchObject({ kind: 'user_prompt', text: '/status' });
      await waitFor(() => events.some((e) => e.kind === 'command_output'));

      const output = events.find((e) => e.kind === 'command_output');
      expect(output).toMatchObject({ text: expect.stringContaining('Test thread') });
      const text = output && output.kind === 'command_output' ? output.text : '';
      expect(text).toContain('git branch: main');
      // `status` is a tagged object (`{ type: 'active', ... }`) in the real
      // protocol, not a plain string — regression coverage for a live bug
      // where this silently printed "unknown" instead of "active".
      expect(text).toContain('status:     active');
      // No real turn ran (never touched `turn/start`), but a synthetic,
      // all-null `turn_complete` still follows — that is what clears the
      // browser's "three dots" busy indicator, which is armed by
      // `user_prompt` and disarmed only by `turn_complete`. Without it, a
      // live `/status` left the indicator spinning forever.
      expect(session.busy).toBe(false);
      expect(events.find((e) => e.kind === 'turn_complete')).toMatchObject({ isError: false, durationMs: null, inputTokens: null });
    });

    it('/model lists models formatted with id, default marker, and description', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/model');
      await waitFor(() => events.some((e) => e.kind === 'command_output'));
      const output = events.find((e) => e.kind === 'command_output');
      const text = output && output.kind === 'command_output' ? output.text : '';
      expect(text).toContain('gpt-5.6-terra (default)');
      expect(text).toContain('gpt-5.6-fast');
      expect(text).not.toContain('gpt-5.6-fast (default)');
    });

    it('/mcp, /skills, /hooks, /permissions, /ps, /usage, /plugins each resolve to a command_output', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();

      for (const [command, expectedSubstring] of [
        ['/mcp', 'filesystem'],
        ['/skills', 'commit-helper'],
        ['/hooks', 'pre-commit'],
        ['/permissions', 'default'],
        ['/ps', 'npm run dev'],
        ['/usage', '123456'],
        ['/plugins', 'official'],
      ] as const) {
        const events = collect(session);
        session.prompt(command);
        await waitFor(() => events.some((e) => e.kind === 'command_output'));
        const output = events.find((e) => e.kind === 'command_output');
        expect(output && output.kind === 'command_output' ? output.text : '').toContain(expectedSubstring);
      }
    });

    it('/compact and /rename resolve to a success notice, not a command_output, each still followed by a synthetic turn_complete', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/compact');
      await waitFor(() => events.some((e) => e.kind === 'notice' && e.text.includes('Compacting')));

      session.prompt('/rename my thread');
      await waitFor(() => events.some((e) => e.kind === 'notice' && e.text.includes('Renamed thread to "my thread"')));

      // One synthetic turn_complete per slash command, not zero and not one
      // shared — each dismisses its own `user_prompt`'s busy indicator.
      expect(events.filter((e) => e.kind === 'turn_complete')).toHaveLength(2);
      expect(events.some((e) => e.kind === 'command_output')).toBe(false);
    });

    it('/rename with no argument reports usage instead of calling the RPC', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/rename');
      await waitFor(() => events.some((e) => e.kind === 'notice'));
      expect(events.find((e) => e.kind === 'notice')).toMatchObject({ text: 'Usage: /rename <name>' });
    });

    it('/goal with no argument reports "no goal set" when the fixture has none', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/goal');
      await waitFor(() => events.some((e) => e.kind === 'command_output'));
      expect(events.find((e) => e.kind === 'command_output')).toMatchObject({ text: expect.stringContaining('No goal set') });
    });

    it('/memories with an invalid mode reports usage instead of guessing', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/memories sideways');
      await waitFor(() => events.some((e) => e.kind === 'notice'));
      expect(events.find((e) => e.kind === 'notice')).toMatchObject({ text: 'Usage: /memories enabled|disabled|reset' });
    });

    it('/review runs as a real turn on the same thread (busy until the real turn_complete), unlike the other commands\' synthetic one', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/review');
      // Busy synchronously, before any RPC round-trip even resolves — unlike
      // `runSlashCommand`'s commands, which only go busy for the duration of
      // one await.
      expect(session.busy).toBe(true);
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

      expect(events.find((e) => e.kind === 'text')).toMatchObject({ text: 'Looks fine.' });
      expect(events.some((e) => e.kind === 'command_output')).toBe(false);
      // The real turn's own `turn/completed` carries a duration; the
      // synthetic one `runSlashCommand` emits for every other command never
      // does — this is what tells the two apart.
      expect(events.find((e) => e.kind === 'turn_complete')).toMatchObject({ durationMs: 5 });
      await waitFor(() => session?.busy === false);
    });

    it('/archive ends the session after a successful thread/archive', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/archive');
      await waitFor(() => session?.status === 'killed');
      expect(events.find((e) => e.kind === 'notice')).toMatchObject({ text: expect.stringContaining('archived') });
      expect(session.isAlive()).toBe(false);
    });

    it('an unrecognized slash command still falls through to a real turn, unchanged from before this feature', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      session.prompt('/vim');
      expect(session.busy).toBe(true);
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
      expect(events.find((e) => e.kind === 'text')).toMatchObject({ text: 'echo: /vim' });
    });

    it('/diff shells out to git directly (no app-server RPC) and reports tracked and untracked changes', async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-codex-diff-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: repo });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
        fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
        execFileSync('git', ['add', 'tracked.txt'], { cwd: repo });
        execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });
        fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\ntwo\n');
        fs.writeFileSync(path.join(repo, 'new-file.txt'), 'brand new\n');

        server = makeServer();
        session = new CodexSession(makeSpec({ cwd: repo }), server);
        await session.start();
        const events = collect(session);

        session.prompt('/diff');
        await waitFor(() => events.some((e) => e.kind === 'command_output'));
        const text = events.find((e) => e.kind === 'command_output');
        const diff = text && text.kind === 'command_output' ? text.text : '';
        expect(diff).toContain('tracked.txt');
        expect(diff).toContain('+two');
        expect(diff).toContain('new-file.txt');
        expect(diff).toContain('+brand new');
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });

    it('/diff reports "No changes." for a clean working tree', async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-codex-diff-clean-'));
      try {
        execFileSync('git', ['init', '-q'], { cwd: repo });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
        fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
        execFileSync('git', ['add', 'tracked.txt'], { cwd: repo });
        execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: repo });

        server = makeServer();
        session = new CodexSession(makeSpec({ cwd: repo }), server);
        await session.start();
        const events = collect(session);

        session.prompt('/diff');
        await waitFor(() => events.some((e) => e.kind === 'command_output'));
        expect(events.find((e) => e.kind === 'command_output')).toMatchObject({ text: 'No changes.' });
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });

    it('a slash-command RPC failure surfaces as an error notice instead of crashing the session', async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-codex-diff-notgit-'));
      try {
        // No `git init` — `/diff` should fail cleanly, not throw uncaught.
        server = makeServer();
        session = new CodexSession(makeSpec({ cwd: repo }), server);
        await session.start();
        const events = collect(session);

        session.prompt('/diff');
        await waitFor(() => events.some((e) => e.kind === 'notice' && e.level === 'error'));
        expect(events.find((e) => e.kind === 'notice')).toMatchObject({ text: expect.stringContaining('/diff failed') });
        expect(session.isAlive()).toBe(true);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });

    it('/init sends Codex standard AGENTS.md prompt as a real turn (PA-234)', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      expect(session.prompt('/init')).toBe(true);
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

      const reply = events.find((e) => e.kind === 'text');
      expect(reply?.kind === 'text' ? reply.text : '').toContain('Generate a file named AGENTS.md');
      expect(reply?.kind === 'text' ? reply.text : '').toBe(`echo: ${CODEX_INIT_PROMPT}`);
    });

    it('advertises Plan collaboration mode, switches via /plan and setMode, and runs /plan <prompt> in plan mode (PA-234)', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      const events = collect(session);
      await session.start();

      await waitFor(() => events.some((e) => e.kind === 'modes_available'));
      const modesEvent = events.find((e) => e.kind === 'modes_available');
      expect(modesEvent?.kind === 'modes_available' ? modesEvent.modes.map((m) => m.id) : []).toEqual([
        'default',
        'plan',
      ]);
      expect(session.supportsPlanMode).toBe(true);

      events.length = 0;
      session.prompt('/plan');
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
      expect(session.currentMode).toBe('plan');
      expect(events.some((e) => e.kind === 'mode_changed' && e.mode === 'plan')).toBe(true);

      events.length = 0;
      session.prompt('/plan off');
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
      expect(session.currentMode).toBe('default');
      expect(events.some((e) => e.kind === 'mode_changed' && e.mode === 'default')).toBe(true);

      events.length = 0;
      session.prompt('/plan design the migration');
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
      expect(session.currentMode).toBe('plan');
      const reply = events.find((e) => e.kind === 'text');
      expect(reply?.kind === 'text' ? reply.text : '').toContain('design the migration [mode:plan]');
    });

    it('marks /plan as terminal-only when the app-server does not expose collaborationMode/list (PA-234)', async () => {
      server = makeServer({ FAKE_CODEX_NO_PLAN_MODE: '1' });
      session = new CodexSession(makeSpec(), server);
      const events = collect(session);
      await session.start();

      await waitFor(() =>
        events.some(
          (e) =>
            e.kind === 'commands_available' &&
            e.commands.some((c) => c.name === 'plan' && c.availability === 'terminal-only'),
        ),
      );
      expect(session.supportsPlanMode).toBe(false);
      expect(events.some((e) => e.kind === 'modes_available')).toBe(false);
    });

    it('forks an existing thread via thread/fork when forkSession is true and backfills history (PA-234)', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec({ resumeAgentSessionId: 'thread_parent', forkSession: true }), server);
      const events = collect(session);
      await session.start();

      expect(session.agentSessionId).toMatch(/^thread_fork_/);
      expect(session.agentSessionId).not.toBe('thread_parent');
      expect(events.find((e) => e.kind === 'user_prompt')).toMatchObject({ text: 'original turn before fork' });
      expect(events.find((e) => e.kind === 'text')).toMatchObject({ text: 'Original assistant reply.' });
    });

    it('exposes one picker entry per enabled skill and expands /<skill> to a $skill mention + UserInput::Skill (PA-234)', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      const events = collect(session);
      await session.start();

      await waitFor(() =>
        events.some(
          (e) =>
            e.kind === 'commands_available' &&
            e.commands.some((c) => c.name === 'commit-helper' && c.source === 'skill'),
        ),
      );
      const latestCommands = [...events].reverse().find((e) => e.kind === 'commands_available');
      const commands = latestCommands?.kind === 'commands_available' ? latestCommands.commands : [];
      expect(commands.find((c) => c.name === 'commit-helper')).toMatchObject({
        name: 'commit-helper',
        source: 'skill',
        description: 'Writes commit messages',
      });
      // Disabled skills must not appear as runnable picker entries.
      expect(commands.some((c) => c.name === 'disabled-skill')).toBe(false);

      events.length = 0;
      session.prompt('/commit-helper write a release note');
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
      const reply = events.find((e) => e.kind === 'text');
      expect(reply?.kind === 'text' ? reply.text : '').toContain('$commit-helper write a release note');
      expect(reply?.kind === 'text' ? reply.text : '').toContain(
        '[skills:commit-helper@/tmp/skills/commit-helper/SKILL.md]',
      );
    });

    it('loads custom prompts from promptsDir, advertises them as custom commands, and expands arguments server-side (PA-234)', async () => {
      const promptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-codex-session-prompts-'));
      try {
        fs.writeFileSync(
          path.join(promptsDir, 'draft-pr.md'),
          [
            '---',
            'description: "Draft a PR summary"',
            'argument-hint: "<base> <topic>"',
            '---',
            'Draft PR against $1 covering $2 (all: $ARGUMENTS).',
          ].join('\n'),
        );
        fs.writeFileSync(
          path.join(promptsDir, 'named-check.md'),
          'Check $TARGET on branch $BRANCH.',
        );

        server = makeServer();
        session = new CodexSession(makeSpec({ promptsDir }), server);
        const events = collect(session);
        await session.start();

        const commandsEvent = events.find((e) => e.kind === 'commands_available');
        const commands = commandsEvent?.kind === 'commands_available' ? commandsEvent.commands : [];
        expect(commands.find((c) => c.name === 'prompts:draft-pr')).toMatchObject({
          name: 'prompts:draft-pr',
          aliases: ['draft-pr'],
          description: 'Draft a PR summary',
          argumentHint: '<base> <topic>',
          source: 'custom',
        });

        events.length = 0;
        session.prompt('/prompts:draft-pr main "slash commands"');
        await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
        const reply = events.find((e) => e.kind === 'text');
        expect(reply?.kind === 'text' ? reply.text : '').toBe(
          'echo: Draft PR against main covering slash commands (all: main "slash commands").',
        );

        // Named argument expansion via bare alias
        events.length = 0;
        session.prompt('/named-check TARGET=codex-session.ts BRANCH=epic/pa-229');
        await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
        const namedReply = events.find((e) => e.kind === 'text');
        expect(namedReply?.kind === 'text' ? namedReply.text : '').toBe(
          'echo: Check codex-session.ts on branch epic/pa-229.',
        );

        // Missing named argument surfaces an error notice + synthetic turn_complete without calling turn/start
        events.length = 0;
        session.prompt('/prompts:named-check TARGET=codex-session.ts');
        await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
        expect(events.find((e) => e.kind === 'notice')).toMatchObject({
          level: 'error',
          text: expect.stringContaining('$BRANCH'),
        });
        expect(events.some((e) => e.kind === 'text')).toBe(false);
      } finally {
        fs.rmSync(promptsDir, { recursive: true, force: true });
      }
    });

    it('maps new 0.174.0 RPCs (/experimental, /clean, /ps clean, /mcp reload, /memories status, /permissions <id>) (PA-234)', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();

      const expEvents = collect(session);
      session.prompt('/experimental');
      await waitFor(() => expEvents.some((e) => e.kind === 'command_output'));
      expect(expEvents.find((e) => e.kind === 'command_output')).toMatchObject({
        text: expect.stringContaining('multi_agent_v2'),
      });

      const memEvents = collect(session);
      session.prompt('/memories');
      await waitFor(() => memEvents.some((e) => e.kind === 'command_output'));
      const memOut = memEvents.find((e) => e.kind === 'command_output');
      expect(memOut?.kind === 'command_output' ? memOut.text : '').toContain('Remembered repo architecture.');

      for (const [cmd, expectedNotice] of [
        ['/clean', 'Stopped all background terminals.'],
        ['/ps clean', 'Stopped all background terminals.'],
        ['/ps terminate p1', 'Terminated background terminal "p1".'],
        ['/mcp reload', 'Reloaded MCP server configuration.'],
        ['/permissions default', 'Switched permission profile to "default".'],
        ['/experimental enable multi_agent_v2', 'Enabled experimental feature "multi_agent_v2".'],
      ] as const) {
        const evs = collect(session);
        session.prompt(cmd);
        await waitFor(() => evs.some((e) => e.kind === 'notice'));
        expect(evs.find((e) => e.kind === 'notice')).toMatchObject({ text: expectedNotice });
      }
    });

    it('augments Codex commands through ServerLocalCommandRegistry with PocketAgent actions and terminal-only entries (PA-234)', () => {
      const registry = createServerLocalCommandRegistry();
      const augmented = registry.augmentCommands(
        [{ name: 'status', description: 'Status', argumentHint: '', aliases: [], source: 'builtin' }],
        'codex',
      );
      for (const desc of CODEX_LOCAL_SLASH_COMMAND_DESCRIPTORS) {
        expect(augmented.find((c) => c.name === desc.name)).toMatchObject({
          name: desc.name,
          source: 'pocketagent',
        });
      }
      for (const termOnly of TERMINAL_ONLY_COMMANDS_BY_AGENT.codex) {
        expect(augmented.find((c) => c.name === termOnly.name)).toMatchObject({
          name: termOnly.name,
          availability: 'terminal-only',
        });
      }
    });
  });

  describe('prompt prediction (PA-239)', () => {
    it('requests thread/prediction/request on turn completion and emits prompt_suggestion without keeping busy', async () => {
      server = makeServer({ FAKE_CODEX_PREDICTION: 'Run the Codex test suite' });
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);
      const busyTransitions: boolean[] = [];
      session.on('busy', (b) => busyTransitions.push(b));

      session.prompt('hello');
      await waitFor(() => events.some((e) => e.kind === 'prompt_suggestion'));

      const turnCompleteIdx = events.findIndex((e) => e.kind === 'turn_complete');
      const suggestionIdx = events.findIndex((e) => e.kind === 'prompt_suggestion');
      expect(turnCompleteIdx).toBeGreaterThanOrEqual(0);
      expect(suggestionIdx).toBeGreaterThan(turnCompleteIdx);
      expect(events[suggestionIdx]).toEqual({
        kind: 'prompt_suggestion',
        suggestion: 'Run the Codex test suite',
      });
      expect(busyTransitions).toEqual([true, false]);
      expect(session.busy).toBe(false);
    });

    it('degrades silently when thread/prediction/request is unsupported, failed, or returns null text', async () => {
      for (const mode of ['unsupported', 'failed', 'null']) {
        server = makeServer({ FAKE_CODEX_PREDICTION: mode });
        session = new CodexSession(makeSpec(), server);
        await session.start();
        const events = collect(session);

        session.prompt('hello');
        await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
        await new Promise((r) => setTimeout(r, 40));

        expect(events.some((e) => e.kind === 'prompt_suggestion')).toBe(false);
        expect(events.some((e) => e.kind === 'notice' && e.level === 'error')).toBe(false);
        expect(session.busy).toBe(false);

        session.terminate();
        server.dispose();
        session = null;
        server = null;
      }
    });

    it('ignores stale thread/prediction/updated from an earlier turn once a new turn has started', async () => {
      server = makeServer();
      session = new CodexSession(makeSpec(), server);
      await session.start();
      const events = collect(session);

      // Complete turn 1 (which had turn id 'turn_1' in fixture)
      session.prompt('first');
      await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

      // Start turn 2 so session is busy again
      session.prompt('SLOW');
      expect(session.busy).toBe(true);

      // Inject a late thread/prediction/updated while turn 2 is in flight
      // @ts-expect-error -- testing private handleMessage for stale-turn race protection
      session.handleMessage({
        method: 'thread/prediction/updated',
        params: {
          threadId: session.agentSessionId,
          sourceTurnId: 'turn_1',
          result: { type: 'completed', text: 'stale suggestion from turn 1' },
        },
      });
      expect(events.some((e) => e.kind === 'prompt_suggestion')).toBe(false);
    });
  });
});
