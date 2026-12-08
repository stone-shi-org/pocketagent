import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@pocketagent/protocol';
import { createServerLocalCommandRegistry } from '../src/sessions/local-commands.js';
import { OpencodeServerManager } from '../src/sessions/opencode-server.js';
import { OpencodeSession, type OpencodeSessionSpec } from '../src/sessions/opencode-session.js';
import { waitFor } from './helpers.js';

const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-opencode-server.mjs',
);

interface RecordedFixtureRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

function makeServer(v2 = false): OpencodeServerManager {
  return new OpencodeServerManager({
    executablePath: FIXTURE,
    env: {
      ...process.env,
      ...(v2 ? { OPENCODE_FIXTURE_VERSION: 'v2' } : {}),
    },
    cwd: process.cwd(),
  });
}

function makeSpec(overrides: Partial<OpencodeSessionSpec> = {}): OpencodeSessionSpec {
  return {
    id: 'sess_oc_local',
    title: 'opencode · project',
    agent: 'opencode',
    agentDisplayName: 'opencode',
    cwd: process.cwd(),
    workspaceLabel: 'project',
    eventBufferBytes: 1024 * 1024,
    createdAt: Date.now(),
    ...overrides,
  };
}

async function fetchRecordedRequests(
  server: OpencodeServerManager,
): Promise<RecordedFixtureRequest[]> {
  const res = await server.request<{ requests: RecordedFixtureRequest[] }>('/__test/requests');
  return res.requests;
}

function collect(session: OpencodeSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.on('event', (_seq, event) => events.push(event));
  return events;
}

describe('PA-235 OpenCode built-in slash commands (v1)', () => {
  let server: OpencodeServerManager | null = null;
  let session: OpencodeSession | null = null;

  afterEach(() => {
    session?.terminate();
    server?.dispose();
    session = null;
    server = null;
  });

  it('merges all built-ins + custom commands + terminal-only entries without duplicating /init', async () => {
    server = makeServer(false);
    session = new OpencodeSession(makeSpec(), server);
    const registry = createServerLocalCommandRegistry();
    session.buffer.setEventTransform((event) => {
      if (event.kind !== 'commands_available') return event;
      return {
        kind: 'commands_available',
        commands: registry.augmentCommands(event.commands, session!.spec.agent, session!),
      };
    });

    const events = collect(session);
    await session.start();
    await waitFor(() => events.some((e) => e.kind === 'commands_available'));

    const cmdEvent = events.find((e) => e.kind === 'commands_available');
    expect(cmdEvent?.kind).toBe('commands_available');
    const commands = cmdEvent && cmdEvent.kind === 'commands_available' ? cmdEvent.commands : [];

    for (const builtin of ['init', 'compact', 'undo', 'redo', 'share', 'models', 'sessions', 'help']) {
      expect(commands.find((c) => c.name === builtin)).toMatchObject({
        name: builtin,
        source: 'pocketagent',
      });
    }
    // `init` returned by GET /command is deduplicated rather than listed twice.
    expect(commands.filter((c) => c.name === 'init')).toHaveLength(1);
    // Custom command from GET /command remains a non-local agent command.
    const review = commands.find((c) => c.name === 'review');
    expect(review).toBeDefined();
    expect(review?.source).not.toBe('pocketagent');
    // Terminal-only entries are appended with availability: 'terminal-only'.
    for (const termOnly of ['themes', 'editor', 'connect', 'details', 'exit']) {
      expect(commands.find((c) => c.name === termOnly)).toMatchObject({
        name: termOnly,
        availability: 'terminal-only',
      });
    }
  });

  it('backs /init, /compact, /undo, /redo, /share, /models, /sessions, and /help with v1 routes', async () => {
    server = makeServer(false);
    session = new OpencodeSession(makeSpec({ model: 'omniroute/deepseek-v4-flash' }), server);
    const registry = createServerLocalCommandRegistry();
    session.buffer.setEventTransform((event) => {
      if (event.kind !== 'commands_available') return event;
      return {
        kind: 'commands_available',
        commands: registry.augmentCommands(event.commands, session!.spec.agent, session!),
      };
    });

    const events = collect(session);
    await session.start();
    await waitFor(() => events.some((e) => e.kind === 'commands_available'));
    await waitFor(() => events.some((e) => e.kind === 'models_available'));

    const sid = session.agentSessionId!;

    // 1. /init -> POST /session/:id/init with providerID/modelID
    const initRes = await registry.execute(session, 'init', '');
    expect(initRes).toEqual({ handled: true, command: 'init' });
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    let recorded = await fetchRecordedRequests(server);
    expect(recorded.some((r) => r.method === 'POST' && r.path === `/session/${sid}/init`)).toBe(true);
    const initReq = recorded.find((r) => r.method === 'POST' && r.path === `/session/${sid}/init`);
    expect(initReq?.body).toEqual({ providerID: 'omniroute', modelID: 'deepseek-v4-flash' });

    // 2. /compact (and alias /summarize) -> POST /session/:id/summarize
    events.length = 0;
    const compactRes = await registry.execute(session, 'summarize', '');
    expect(compactRes).toEqual({ handled: true, command: 'compact' });
    recorded = await fetchRecordedRequests(server);
    expect(recorded.some((r) => r.method === 'POST' && r.path === `/session/${sid}/summarize`)).toBe(true);
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('compaction'))).toBe(true);

    // 3. /undo with no messages yet -> clear message, NEVER hits /prompt_async
    events.length = 0;
    const emptyUndoRes = await registry.execute(session, 'undo', '');
    expect(emptyUndoRes).toEqual({ handled: true, command: 'undo' });
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('Nothing to undo'))).toBe(true);

    // Run two real prompts so /undo can revert the last message, then /redo restores it
    events.length = 0;
    session.prompt('first turn');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    events.length = 0;
    session.prompt('second turn');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

    // 4. /undo -> POST /session/:id/revert on last user message (no user_prompt emitted)
    events.length = 0;
    const undoRes = await registry.execute(session, 'undo', '');
    expect(undoRes).toEqual({ handled: true, command: 'undo' });
    expect(events.some((e) => e.kind === 'user_prompt')).toBe(false);
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('Reverted session to message'))).toBe(true);
    recorded = await fetchRecordedRequests(server);
    const revertReqs = recorded.filter((r) => r.method === 'POST' && r.path === `/session/${sid}/revert`);
    expect(revertReqs).toHaveLength(1);
    expect(revertReqs[0]?.body).toMatchObject({ messageID: expect.stringMatching(/^msg_u_/) });

    // 5. /redo -> POST /session/:id/unrevert
    events.length = 0;
    const redoRes = await registry.execute(session, 'redo', '');
    expect(redoRes).toEqual({ handled: true, command: 'redo' });
    recorded = await fetchRecordedRequests(server);
    expect(recorded.some((r) => r.method === 'POST' && r.path === `/session/${sid}/unrevert`)).toBe(true);
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('Restored reverted messages'))).toBe(true);

    // 6. /share -> POST /session/:id/share with publication disclosure
    events.length = 0;
    const shareRes = await registry.execute(session, 'share', '');
    expect(shareRes).toEqual({ handled: true, command: 'share' });
    recorded = await fetchRecordedRequests(server);
    expect(recorded.some((r) => r.method === 'POST' && r.path === `/session/${sid}/share`)).toBe(true);
    const shareOut = events.find((e) => e.kind === 'command_output');
    expect(shareOut?.kind).toBe('command_output');
    if (shareOut?.kind === 'command_output') {
      expect(shareOut.text).toContain(`https://opencode.example/s/${sid}`);
      expect(shareOut.text.toLowerCase()).toContain('published');
      expect(shareOut.text.toLowerCase()).toContain('anyone with the link');
    }

    // 7. /models -> lists available models and switches when given an explicit model
    events.length = 0;
    await registry.execute(session, 'models', '');
    expect(
      events.some((e) => e.kind === 'command_output' && e.text.includes('omniroute/deepseek-v4-pro')),
    ).toBe(true);

    events.length = 0;
    await registry.execute(session, 'models', 'omniroute/deepseek-v4-pro');
    expect(events.some((e) => e.kind === 'model_changed' && e.model === 'omniroute/deepseek-v4-pro')).toBe(true);

    // 8. /sessions -> helpful command_output fallback (browser intercepts first in UI)
    events.length = 0;
    await registry.execute(session, 'sessions', 'auth');
    expect(
      events.some((e) => e.kind === 'command_output' && e.text.includes('matching "auth"')),
    ).toBe(true);

    // 9. /help -> merged command list (PocketAgent-handled, custom /review, terminal-only /themes)
    events.length = 0;
    await registry.execute(session, 'help', '');
    const helpOut = events.find((e) => e.kind === 'command_output');
    expect(helpOut?.kind).toBe('command_output');
    if (helpOut?.kind === 'command_output') {
      expect(helpOut.text).toContain('/undo');
      expect(helpOut.text).toContain('/review');
      expect(helpOut.text).toContain('/themes');
    }

    // 10. Custom command /review is NOT intercepted by ServerLocalCommandRegistry and still hits POST /session/:id/command
    expect(registry.matchPromptText('/review main', 'opencode', session)).toBeNull();
    events.length = 0;
    session.prompt('/review main');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    recorded = await fetchRecordedRequests(server);
    expect(
      recorded.some(
        (r) =>
          r.method === 'POST' &&
          r.path === `/session/${sid}/command` &&
          typeof r.body === 'object' &&
          r.body !== null &&
          (r.body as { command?: string }).command === 'review',
      ),
    ).toBe(true);
  });

  it('guarantees typing /undo never reaches the model as chat text (via registry OR direct prompt)', async () => {
    server = makeServer(false);
    session = new OpencodeSession(makeSpec(), server);
    const registry = createServerLocalCommandRegistry();
    const events = collect(session);
    await session.start();
    await waitFor(() => events.some((e) => e.kind === 'commands_available'));

    // Via WS fallback intercept: ServerLocalCommandRegistry matches /undo before promptQueue.submit
    const matched = registry.matchPromptText('/undo', 'opencode', session);
    expect(matched?.command.name).toBe('undo');

    // Even if someone calls session.prompt('/undo') directly, it must NEVER hit /prompt_async
    events.length = 0;
    expect(session.prompt('/undo')).toBe(true);
    await waitFor(() => events.some((e) => e.kind === 'command_output'));

    expect(events.some((e) => e.kind === 'user_prompt')).toBe(false);
    const recorded = await fetchRecordedRequests(server);
    const promptCalls = recorded.filter((r) => r.path.endsWith('/prompt_async'));
    expect(promptCalls).toHaveLength(0);
  });
});

describe('PA-235 OpenCode built-in slash commands (v2)', () => {
  let server: OpencodeServerManager | null = null;
  let session: OpencodeSession | null = null;

  afterEach(() => {
    session?.terminate();
    server?.dispose();
    session = null;
    server = null;
  });

  it('backs /init, /compact, multi-step /undo and /redo, and /share notice with v2 /api/* routes', async () => {
    server = makeServer(true);
    session = new OpencodeSession(makeSpec(), server);
    const registry = createServerLocalCommandRegistry();
    const events = collect(session);
    await session.start();
    await waitFor(() => events.some((e) => e.kind === 'commands_available'));
    await waitFor(() => events.some((e) => e.kind === 'models_available'));

    const sid = session.agentSessionId!;

    // 1. /init on v2 -> POST /api/session/:id/command { name: 'init', text }
    const initRes = await registry.execute(session, 'init', 'focus on backend');
    expect(initRes).toEqual({ handled: true, command: 'init' });
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    let recorded = await fetchRecordedRequests(server);
    expect(
      recorded.some(
        (r) =>
          r.method === 'POST' &&
          r.path === `/api/session/${sid}/command` &&
          typeof r.body === 'object' &&
          r.body !== null &&
          (r.body as { name?: string; text?: string }).name === 'init' &&
          (r.body as { name?: string; text?: string }).text === 'focus on backend',
      ),
    ).toBe(true);

    // 2. /compact on v2 -> POST /api/session/:id/compact
    events.length = 0;
    const compactRes = await registry.execute(session, 'compact', '');
    expect(compactRes).toEqual({ handled: true, command: 'compact' });
    recorded = await fetchRecordedRequests(server);
    expect(recorded.some((r) => r.method === 'POST' && r.path === `/api/session/${sid}/compact`)).toBe(true);
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('msg_compact_'))).toBe(true);

    // 3. /redo with no staged revert -> clear message without erroring
    events.length = 0;
    await registry.execute(session, 'redo', '');
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('Nothing to redo'))).toBe(true);

    // Create two user messages to test multi-step /undo and /redo
    events.length = 0;
    session.prompt('first v2 prompt');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));
    events.length = 0;
    session.prompt('second v2 prompt');
    await waitFor(() => events.some((e) => e.kind === 'turn_complete'));

    // First /undo -> POST /api/session/:id/revert/stage on 2nd user message
    events.length = 0;
    await registry.execute(session, 'undo', '');
    recorded = await fetchRecordedRequests(server);
    let stageReqs = recorded.filter((r) => r.method === 'POST' && r.path === `/api/session/${sid}/revert/stage`);
    expect(stageReqs).toHaveLength(1);
    const secondMsgId = (stageReqs[0]?.body as { messageID?: string }).messageID;
    expect(secondMsgId).toMatch(/^msg_u_/);
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('1 file reverted'))).toBe(true);

    // Second /undo -> steps back to 1st user message
    events.length = 0;
    await registry.execute(session, 'undo', '');
    recorded = await fetchRecordedRequests(server);
    stageReqs = recorded.filter((r) => r.method === 'POST' && r.path === `/api/session/${sid}/revert/stage`);
    expect(stageReqs).toHaveLength(2);
    const firstMsgId = (stageReqs[1]?.body as { messageID?: string }).messageID;
    expect(firstMsgId).toMatch(/^msg_u_/);
    expect(firstMsgId).not.toBe(secondMsgId);

    // Third /undo -> already at earliest message
    events.length = 0;
    await registry.execute(session, 'undo', '');
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('earliest message'))).toBe(true);

    // First /redo -> steps forward to 2nd user message via POST /api/session/:id/revert/stage
    events.length = 0;
    await registry.execute(session, 'redo', '');
    recorded = await fetchRecordedRequests(server);
    stageReqs = recorded.filter((r) => r.method === 'POST' && r.path === `/api/session/${sid}/revert/stage`);
    expect(stageReqs).toHaveLength(3);
    expect((stageReqs[2]?.body as { messageID?: string }).messageID).toBe(secondMsgId);

    // Second /redo -> clears staged revert via DELETE /api/session/:id/revert
    events.length = 0;
    await registry.execute(session, 'redo', '');
    recorded = await fetchRecordedRequests(server);
    expect(recorded.some((r) => r.method === 'DELETE' && r.path === `/api/session/${sid}/revert`)).toBe(true);
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('Restored reverted messages'))).toBe(true);

    // 4. /share on v2 -> clearly reports v2 has no share route instead of 404ing
    events.length = 0;
    const shareRes = await registry.execute(session, 'share', '');
    expect(shareRes).toEqual({ handled: true, command: 'share' });
    expect(events.some((e) => e.kind === 'command_output' && e.text.includes('v1-only'))).toBe(true);

    // 5. Direct session.prompt('/undo') never hits POST /api/session/:id/prompt
    events.length = 0;
    const beforePrompts = (await fetchRecordedRequests(server)).filter((r) =>
      r.path.endsWith('/prompt'),
    ).length;
    expect(session.prompt('/undo')).toBe(true);
    await waitFor(() => events.some((e) => e.kind === 'command_output'));
    expect(events.some((e) => e.kind === 'user_prompt')).toBe(false);
    const afterPrompts = (await fetchRecordedRequests(server)).filter((r) =>
      r.path.endsWith('/prompt'),
    ).length;
    expect(afterPrompts).toBe(beforePrompts);
  });
});
