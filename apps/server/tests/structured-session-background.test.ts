import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@pocketagent/protocol';
import { waitFor } from './helpers.js';

/**
 * Background work must keep a Claude session busy (prod session oow6hmdO4i2_,
 * 2026-11-30: the Agents view and the status dot said "done" while background
 * sub-agents ran, and every turn Claude started by itself to deliver one of
 * their notifications ran with `busy` false).
 *
 * The mock replays the message timeline recorded from the real CLI (2.1.328,
 * `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, a `run_in_background` Bash):
 *
 *   running · tool_use · background_tasks_changed [t] · task_started ·
 *   tool_result · text · result · idle      ← "idle" with t still running
 *   … task_notification · background_tasks_changed [] ·
 *   running (~80 ms later, nobody prompted) · text · result · idle
 *
 * The test feeds it step by step, so each in-between state can be asserted.
 */
type Msg = Record<string, unknown>;
const feed: { push: (m: Msg) => void; prompts: unknown[]; stopped: string[] } = {
  push: () => {},
  prompts: [],
  stopped: [],
};

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const queue: Msg[] = [];
    let wake: (() => void) | null = null;
    feed.push = (m) => {
      queue.push(m);
      wake?.();
      wake = null;
    };
    void (async () => {
      for await (const p of prompt) feed.prompts.push(p);
    })();
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'sess_bg' };
        for (;;) {
          while (queue.length > 0) yield queue.shift()!;
          await new Promise<void>((r) => (wake = r));
        }
      },
      interrupt: async () => {},
      stopTask: async (id: string) => {
        feed.stopped.push(id);
      },
      setPermissionMode: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setModel: async () => {},
      applyFlagSettings: async () => {},
    };
  },
}));

const { StructuredSession } = await import('../src/sessions/structured-session.js');

const state = (s: string): Msg => ({ type: 'system', subtype: 'session_state_changed', state: s });
const tasks = (...ids: string[]): Msg => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: `sleep ${id}` })),
});
const text = (t: string): Msg => ({
  type: 'assistant',
  message: { id: `m_${t}`, role: 'assistant', content: [{ type: 'text', text: t }] },
  parent_tool_use_id: null,
});
const result = (): Msg => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  stop_reason: 'end_turn',
  num_turns: 1,
  duration_ms: 5,
  total_cost_usd: 0,
  usage: { input_tokens: 1, output_tokens: 1 },
});

function makeSession() {
  return new StructuredSession({
    id: 'bg-session',
    title: 'Test',
    agent: 'claude',
    agentDisplayName: 'Claude Code',
    cwd: '/tmp',
    env: {},
    workspaceLabel: 'tmp',
    eventBufferBytes: 256 * 1024,
    createdAt: Date.now(),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('StructuredSession: background tasks and self-started turns', () => {
  let session: InstanceType<typeof StructuredSession> | null = null;
  const originalGrace = StructuredSession.WAKE_GRACE_MS;
  afterEach(() => {
    session?.terminate();
    session = null;
    StructuredSession.WAKE_GRACE_MS = originalGrace;
    feed.stopped.length = 0;
  });

  async function started() {
    session = makeSession();
    const events: AgentEvent[] = [];
    session.on('event', (_seq: number, e: AgentEvent) => events.push(e));
    let idles = 0;
    session.on('idle', () => idles++);
    await session.start();
    await waitFor(() => session?.agentSessionId === 'sess_bg');
    return { s: session, events, idles: () => idles };
  }
  const turnCompletes = (events: AgentEvent[]) => events.filter((e) => e.kind === 'turn_complete');

  it('stays busy through a turn that ends with background work live, the drain gap and the self-started wake', async () => {
    const { s, events, idles } = await started();
    s.prompt('run it in the background');
    feed.push(state('running'));
    feed.push(tasks('t1'));
    feed.push(text('started'));
    feed.push(result());
    feed.push(state('idle'));
    await waitFor(() => events.some((e) => e.kind === 'text' && e.text === 'started'));
    await sleep(50);

    // The turn ended; the session's work did not.
    expect(s.busy).toBe(true);
    expect(turnCompletes(events)).toHaveLength(0);
    expect(s.backgroundCommands).toEqual(['sleep t1']);
    expect(idles()).toBe(0);

    // The task finishes: the gap before Claude wakes itself must not read as idle.
    feed.push({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' });
    feed.push(tasks());
    await sleep(100);
    expect(s.busy).toBe(true);
    expect(turnCompletes(events)).toHaveLength(0);

    // Nobody prompted this turn.
    feed.push(state('running'));
    feed.push(text('finished'));
    await waitFor(() => events.some((e) => e.kind === 'text' && e.text === 'finished'));
    expect(s.busy).toBe(true);
    feed.push(result());
    feed.push(state('idle'));
    await waitFor(() => s.busy === false);

    expect(turnCompletes(events)).toHaveLength(1);
    expect(idles()).toBe(1);
    expect(s.backgroundCommands).toEqual([]);
  });

  it('marks a turn Claude starts by itself busy even on a CLI with no session_state events', async () => {
    const { s, events } = await started();
    expect(s.busy).toBe(false);
    feed.push(text('woke up on my own'));
    await waitFor(() => s.busy === true);
    const since = s.busySince;
    expect(since).not.toBeNull();
    feed.push(result());
    await waitFor(() => s.busy === false);
    expect(turnCompletes(events)).toHaveLength(1);
  });

  it('settles after the wake grace when the drained tasks never wake Claude', async () => {
    StructuredSession.WAKE_GRACE_MS = 200;
    const { s, events } = await started();
    s.prompt('go');
    feed.push(tasks('t1'));
    feed.push(result());
    await waitFor(() => s.backgroundCommands.length === 1);
    feed.push(tasks());
    await sleep(80);
    expect(s.busy).toBe(true);
    await waitFor(() => s.busy === false, { timeout: 2_000 });
    expect(turnCompletes(events)).toHaveLength(1);
  });

  it('Interrupt with no turn running stops the background tasks holding the session', async () => {
    const { s, events } = await started();
    s.prompt('start a dev server');
    feed.push(tasks('dev1', 'dev2'));
    feed.push(result());
    await waitFor(() => s.backgroundCommands.length === 2);

    await s.interrupt();
    expect(feed.stopped.sort()).toEqual(['dev1', 'dev2']);
    expect(events.some((e) => e.kind === 'notice' && e.text === 'Stopped 2 background tasks.')).toBe(true);
  });

  it('a session that ends with background work live still delivers its held turn_complete', async () => {
    const { s, events } = await started();
    s.prompt('go');
    feed.push(tasks('t1'));
    feed.push(result());
    await waitFor(() => s.backgroundCommands.length === 1);
    expect(turnCompletes(events)).toHaveLength(0);
    s.terminate();
    await waitFor(() => turnCompletes(events).length === 1);
    expect(s.busy).toBe(false);
  });

  it('PA-199 R8-N2: emits turn_started when prompt() begins a new turn while busy only with background tasks or wake-grace', async () => {
    StructuredSession.WAKE_GRACE_MS = 300;
    const { s } = await started();
    let turnStartedCount = 0;
    s.on('turn_started', () => turnStartedCount++);

    // 1) Idle prompt -> normal busy false->true transition, no `turn_started`.
    expect(s.isTurnActive).toBe(false);
    s.prompt('turn 1');
    expect(s.isTurnActive).toBe(true);
    expect(turnStartedCount).toBe(0);

    // 2) Mid-turn steering prompt while `isTurnActive === true` -> no `turn_started`.
    s.prompt('steer mid turn 1');
    expect(turnStartedCount).toBe(0);

    // 3) Turn 1 ends while background task `t1` keeps `busy === true`, `isTurnActive === false`.
    feed.push(tasks('t1'));
    feed.push(result());
    await waitFor(() => !s.isTurnActive);
    expect(s.busy).toBe(true);

    // Prompt during live background work -> MUST emit `turn_started`!
    s.prompt('turn 2 during bg');
    expect(s.isTurnActive).toBe(true);
    expect(turnStartedCount).toBe(1);

    // 4) Turn 2 ends, background tasks drain -> wake-grace keeps `busy === true`, `isTurnActive === false`.
    feed.push(result());
    await waitFor(() => !s.isTurnActive);
    feed.push(tasks());
    await sleep(60);
    expect(s.busy).toBe(true);
    expect(s.isTurnActive).toBe(false);

    // Prompt during wake-grace -> MUST emit `turn_started`!
    s.prompt('turn 3 during wake-grace');
    expect(s.isTurnActive).toBe(true);
    expect(turnStartedCount).toBe(2);
  });
});
