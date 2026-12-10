import { describe, expect, it } from 'vitest';
import type { AgentEvent, ModelInfo } from '@pocketagent/protocol';
import { appendSpokenSummaryInstruction } from '@pocketagent/protocol';
import {
  applyEvent,
  applyEvents,
  emptyTranscript,
  groupIntoTurns,
  modelDisplayName,
  resolveCurrentModel,
  type ToolItem,
} from './transcript.js';

const toolUse = (id: string, name = 'Read', filePath: string | null = '/a/b.ts'): AgentEvent => ({
  kind: 'tool_use',
  id,
  name,
  input: { file_path: filePath ?? undefined },
  summary: `${name} b.ts`,
  filePath,
});

const permission = (id: string, toolName = 'Write'): AgentEvent => ({
  kind: 'permission_request',
  id,
  toolName,
  input: {},
  title: `Allow ${toolName}?`,
  displayName: null,
  filePath: null,
  reason: null,
  canAllowForSession: true,
  questions: null,
});

describe('transcript: text', () => {
  it('appends assistant and user turns in order', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'hello' },
      { kind: 'text', id: 't1', text: 'hi there' },
    ]);
    expect(state.items.map((i) => i.type)).toEqual(['text', 'text']);
    expect(state.items[0]).toMatchObject({ role: 'user', text: 'hello' });
    expect(state.items[1]).toMatchObject({ role: 'assistant', text: 'hi there' });
  });

  it('carries an attached image on a user prompt through to its item', () => {
    const image = { mediaType: 'image/png' as const, data: 'aGVsbG8=' };
    const state = applyEvent(emptyTranscript(), {
      kind: 'user_prompt',
      id: 'u1',
      text: 'look at this',
      image,
    });
    expect(state.items[0]).toMatchObject({ role: 'user', text: 'look at this', image });
  });

  it('hides the voice spoken-summary instruction from a user prompt (PA-84)', () => {
    // The server appends it to a voice-enabled turn, so it genuinely is in the
    // `user_prompt` event — but the chat must show what the human typed.
    const typed = 'run the tests';
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: appendSpokenSummaryInstruction(typed) },
    ]);
    expect(state.items[0]).toMatchObject({ role: 'user', text: typed });
  });

  it('accumulates deltas into one block', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'text_delta', id: 'd1', text: 'Hel' },
      { kind: 'text_delta', id: 'd1', text: 'lo' },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ text: 'Hello', streaming: true });
  });

  it('replaces the streaming placeholder when the complete block lands', () => {
    // Otherwise the partial and the final would both render.
    const state = applyEvents(emptyTranscript(), [
      { kind: 'text_delta', id: '0', text: 'Par' },
      { kind: 'text', id: 'msg_1_0', text: 'Partial then complete' },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ text: 'Partial then complete', streaming: false });
  });

  it('cleans misleading prompt-too-long prefix on compaction error messages in assistant text', () => {
    const state = applyEvents(emptyTranscript(), [
      {
        kind: 'text',
        id: 'msg_err',
        text: 'Prompt is too long · automatic compaction failed: API Error: 400 No target in combo agent-local-medium has confirmed vision support for this image request',
      },
    ]);
    expect(state.items[0]).toMatchObject({
      type: 'text',
      role: 'assistant',
      text: 'Automatic compaction failed: API Error: 400 No target in combo agent-local-medium has confirmed vision support for this image request',
    });
  });

  it('does not merge deltas from consecutive messages into one block', () => {
    // Regression: delta ids are content-block indices, which restart at 0 for
    // every assistant message. Keying on them alone concatenated one message's
    // preview onto the next and left a duplicate alongside the real blocks.
    const state = applyEvents(emptyTranscript(), [
      { kind: 'text_delta', id: '0', text: "I'll read that file." },
      { kind: 'text', id: 'msg_1_0', text: "I'll read that file." },
      { kind: 'tool_use', id: 't1', name: 'Read', input: {}, summary: 'Read x', filePath: null },
      { kind: 'text_delta', id: '0', text: 'The answer is 42.' },
      { kind: 'text', id: 'msg_2_0', text: 'The answer is 42.' },
    ]);

    const texts = state.items.filter((i) => i.type === 'text');
    expect(texts).toHaveLength(2);
    expect(texts.map((t) => (t as { text: string }).text)).toEqual([
      "I'll read that file.",
      'The answer is 42.',
    ]);
    expect(texts.every((t) => (t as { streaming: boolean }).streaming === false)).toBe(true);
  });

  it('drops a half-written preview when a turn ends without completing it', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'text_delta', id: '0', text: 'interrupted mid-' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: 1,
        durationMs: null,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
      },
    ]);
    expect(state.items.filter((i) => i.type === 'text')).toHaveLength(0);
  });
});

describe('transcript: thinking', () => {
  it('accumulates thinking deltas into one streaming thinking block', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'thinking_delta', id: 'th1', text: 'Hmm, let ' },
      { kind: 'thinking_delta', id: 'th1', text: 'me think.' },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      type: 'thinking',
      key: 'stream_thinking_th1',
      text: 'Hmm, let me think.',
      streaming: true,
    });
  });

  it('replaces the streaming thinking placeholder when the complete thinking block lands', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'thinking_delta', id: 'th1', text: 'Partial thinking' },
      { kind: 'thinking', id: 'k1', text: 'Full finished thought' },
    ]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      type: 'thinking',
      key: 'k_k1',
      text: 'Full finished thought',
      streaming: false,
    });
  });
});

describe('transcript: tools', () => {
  it('joins a result onto its tool call', () => {
    const state = applyEvents(emptyTranscript(), [
      toolUse('t1'),
      { kind: 'tool_result', id: 'r1', toolUseId: 't1', content: 'contents', truncated: false, isError: false },
    ]);
    const tool = state.items[0] as ToolItem;
    expect(tool.type).toBe('tool');
    expect(tool.result).toBe('contents');
    expect(tool.isError).toBe(false);
  });

  it('keeps an image the tool returned, so the card can show what the model saw', () => {
    const image = { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' };
    const state = applyEvents(emptyTranscript(), [
      toolUse('t1'),
      { kind: 'tool_result', id: 'r1', toolUseId: 't1', content: 'shot.png', truncated: false, isError: false, image },
    ]);
    expect((state.items[0] as ToolItem).resultImage).toEqual(image);
    const plain = applyEvents(emptyTranscript(), [
      toolUse('t1'),
      { kind: 'tool_result', id: 'r1', toolUseId: 't1', content: 'x', truncated: false, isError: false },
    ]);
    expect((plain.items[0] as ToolItem).resultImage).toBeUndefined();
  });

  it('ignores a result with no matching call rather than inventing a card', () => {
    const state = applyEvent(emptyTranscript(), {
      kind: 'tool_result',
      id: 'r',
      toolUseId: 'nope',
      content: 'x',
      truncated: false,
      isError: false,
    });
    expect(state.items).toEqual([]);
  });

  it('collects touched files in first-seen order, without duplicates', () => {
    const state = applyEvents(emptyTranscript(), [
      toolUse('t1', 'Read', '/a/one.ts'),
      toolUse('t2', 'Edit', '/a/two.ts'),
      toolUse('t3', 'Read', '/a/one.ts'),
      toolUse('t4', 'Bash', null),
    ]);
    expect(state.files).toEqual(['/a/one.ts', '/a/two.ts']);
  });
});

describe('transcript: approvals', () => {
  it('queues a request and marks the blocked tool card', () => {
    const state = applyEvents(emptyTranscript(), [
      toolUse('t1', 'Write', '/a/x.ts'),
      permission('p1', 'Write'),
    ]);
    expect(state.pending.map((p) => p.id)).toEqual(['p1']);
    expect((state.items[0] as ToolItem).awaitingApproval).toBe(true);
  });

  it('clears the request and marks denial when resolved', () => {
    const state = applyEvents(emptyTranscript(), [
      toolUse('t1', 'Write', '/a/x.ts'),
      permission('p1', 'Write'),
      { kind: 'permission_resolved', id: 'p1', decision: 'deny', message: 'no' },
    ]);
    expect(state.pending).toEqual([]);
    const tool = state.items[0] as ToolItem;
    expect(tool.awaitingApproval).toBe(false);
    expect(tool.denied).toBe(true);
  });

  it('keeps multiple approvals queued in arrival order', () => {
    const state = applyEvents(emptyTranscript(), [permission('p1'), permission('p2')]);
    expect(state.pending.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('does not mark a tool denied when the approval was allowed', () => {
    const state = applyEvents(emptyTranscript(), [
      toolUse('t1', 'Write'),
      permission('p1', 'Write'),
      { kind: 'permission_resolved', id: 'p1', decision: 'allow', message: null },
    ]);
    expect((state.items[0] as ToolItem).denied).toBe(false);
  });
});

describe('transcript: turns', () => {
  it('keeps the latest provider-limit signal as session state, not a transient turn item', () => {
    const state = applyEvent(emptyTranscript(), {
      kind: 'rate_limit',
      provider: 'claude',
      resetsAt: 1_800_000_000_000,
      limitType: 'five_hour',
      resetsAtLabel: null,
    });

    expect(state.rateLimit).toEqual({
      kind: 'rate_limit',
      provider: 'claude',
      resetsAt: 1_800_000_000_000,
      limitType: 'five_hour',
      resetsAtLabel: null,
    });
    expect(state.items).toEqual([]);
  });

  it('tracks busy state between prompt and completion', () => {
    let state = applyEvent(emptyTranscript(), { kind: 'user_prompt', id: 'u', text: 'go' });
    expect(state.busy).toBe(true);

    state = applyEvent(state, {
      kind: 'turn_complete',
      stopReason: 'end_turn',
      isError: false,
      numTurns: 1,
      durationMs: 100,
      costUsd: 0.01,
      inputTokens: 1,
      outputTokens: 2,
    });
    expect(state.busy).toBe(false);
    expect(state.totalCostUsd).toBeCloseTo(0.01);
  });

  it('accumulates cost across turns', () => {
    const turn = (cost: number): AgentEvent => ({
      kind: 'turn_complete',
      stopReason: 'end_turn',
      isError: false,
      numTurns: 1,
      durationMs: null,
      costUsd: cost,
      inputTokens: null,
      outputTokens: null,
    });
    const state = applyEvents(emptyTranscript(), [turn(0.1), turn(0.25)]);
    expect(state.totalCostUsd).toBeCloseTo(0.35);
  });
});

describe('transcript: slash commands', () => {
  it('starts with no commands and commandsLive false', () => {
    const state = emptyTranscript();
    expect(state.commands).toEqual([]);
    expect(state.commandsLive).toBe(false);
  });

  it('sets the command list and flips commandsLive from commands_available', () => {
    const state = applyEvent(emptyTranscript(), {
      kind: 'commands_available',
      commands: [{ name: 'usage', description: 'Show usage', argumentHint: '', aliases: [] }],
    });
    expect(state.commands).toEqual([{ name: 'usage', description: 'Show usage', argumentHint: '', aliases: [] }]);
    expect(state.commandsLive).toBe(true);
  });

  it('marks commandsLive even when commands_available reports an empty list and preserves it across conversation_reset', () => {
    const afterEmpty = applyEvent(emptyTranscript(), {
      kind: 'commands_available',
      commands: [],
    });
    expect(afterEmpty.commands).toEqual([]);
    expect(afterEmpty.commandsLive).toBe(true);

    const afterReset = applyEvent(afterEmpty, {
      kind: 'conversation_reset',
      newConversationId: 'conv-reset-1',
    });
    expect(afterReset.commandsLive).toBe(true);
  });

  it('replaces rather than merges on a later commands_available', () => {
    // Mirrors the SDK's own `commands_changed` semantics: a skill can be
    // discovered *and* retracted mid-session, so this must not accumulate.
    const state = applyEvents(emptyTranscript(), [
      { kind: 'commands_available', commands: [{ name: 'a', description: '', argumentHint: '', aliases: [] }] },
      { kind: 'commands_available', commands: [{ name: 'b', description: '', argumentHint: '', aliases: [] }] },
    ]);
    expect(state.commands).toEqual([{ name: 'b', description: '', argumentHint: '', aliases: [] }]);
  });

  it('renders command_output as its own transcript item', () => {
    const state = applyEvent(emptyTranscript(), {
      kind: 'command_output',
      id: 'u-1',
      text: 'Usage: 12.3k tokens',
    });
    expect(state.items).toEqual([{ type: 'command_output', key: 'co_u-1', text: 'Usage: 12.3k tokens' }]);
  });
});

const MODEL_OPUS: ModelInfo = {
  value: 'claude-opus-4-8',
  displayName: 'Opus',
  description: 'Most capable',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'high'],
};

const MODEL_SONNET: ModelInfo = {
  value: 'sonnet',
  resolvedModel: 'claude-sonnet-5',
  displayName: 'Sonnet',
  description: 'Balanced',
  supportsEffort: false,
  supportedEffortLevels: [],
};

const MODEL_DEFAULT: ModelInfo = {
  value: 'default',
  resolvedModel: 'claude-opus-5[1m]',
  displayName: 'Default (recommended)',
  description: 'Default model',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high'],
};

const MODEL_OPUS_1M: ModelInfo = {
  value: 'opus[1m]',
  resolvedModel: 'claude-opus-5[1m]',
  displayName: 'Opus (1M context)',
  description: 'Opus with 1M context',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high'],
};

function modelFixture(value: string, displayName: string): ModelInfo {
  return { value, displayName, description: '', supportsEffort: false, supportedEffortLevels: [] };
}

describe('transcript: models', () => {
  it('starts with no models', () => {
    expect(emptyTranscript().models).toEqual([]);
  });

  it('sets the model list from models_available', () => {
    const state = applyEvent(emptyTranscript(), {
      kind: 'models_available',
      models: [MODEL_OPUS],
    });
    expect(state.models).toEqual([MODEL_OPUS]);
  });

  it('replaces rather than merges on a later models_available', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'models_available', models: [modelFixture('a', 'A')] },
      { kind: 'models_available', models: [modelFixture('b', 'B')] },
    ]);
    expect(state.models).toEqual([modelFixture('b', 'B')]);
  });

  it('updates the current model on model_changed, effective for the next prompt', () => {
    const state = applyEvents(emptyTranscript(), [
      {
        kind: 'session_started',
        agentSessionId: 's1',
        model: 'claude-sonnet-5',
        cwd: '/tmp',
        tools: [],
        permissionMode: 'default',
      },
      { kind: 'model_changed', model: 'claude-opus-4-8' },
    ]);
    expect(state.model).toBe('claude-opus-4-8');
  });

  it('preserves existing model if session_started carries null model', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'model_changed', model: 'gpt-oss-120b-medium' },
      {
        kind: 'session_started',
        agentSessionId: 's1',
        model: null,
        cwd: '/tmp',
        tools: [],
        permissionMode: 'default',
      },
    ]);
    expect(state.model).toBe('gpt-oss-120b-medium');
  });

  it('preserves user-selected alias when session_started carries matching resolvedModel wire id', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'models_available', models: [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET] },
      { kind: 'model_changed', model: 'opus[1m]' },
      {
        kind: 'session_started',
        agentSessionId: 's1',
        model: 'claude-opus-5[1m]',
        cwd: '/tmp',
        tools: [],
        permissionMode: 'default',
      },
    ]);
    expect(state.model).toBe('opus[1m]');
  });

  it('preserves explicit default selection when session_started carries matching resolvedModel wire id', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'models_available', models: [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET] },
      { kind: 'model_changed', model: 'default' },
      {
        kind: 'session_started',
        agentSessionId: 's1',
        model: 'claude-opus-5[1m]',
        cwd: '/tmp',
        tools: [],
        permissionMode: 'default',
      },
    ]);
    expect(state.model).toBe('default');
  });

  it('updates model when session_started carries a genuinely different model', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'models_available', models: [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET] },
      { kind: 'model_changed', model: 'opus[1m]' },
      {
        kind: 'session_started',
        agentSessionId: 's1',
        model: 'claude-sonnet-5',
        cwd: '/tmp',
        tools: [],
        permissionMode: 'default',
      },
    ]);
    expect(state.model).toBe('claude-sonnet-5');
  });
});

describe('transcript: effort', () => {
  it('starts with no effort override (the model default)', () => {
    expect(emptyTranscript().effort).toBeNull();
  });

  it('sets the effort level on effort_changed', () => {
    const state = applyEvent(emptyTranscript(), { kind: 'effort_changed', effort: 'high' });
    expect(state.effort).toBe('high');
  });

  it('clears back to null (the default) on effort_changed with null', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'effort_changed', effort: 'high' },
      { kind: 'effort_changed', effort: null },
    ]);
    expect(state.effort).toBeNull();
  });
});

describe('transcript: rate_limit', () => {
  it('stores rateLimit on rate_limit event and clears it on user_prompt', () => {
    const rateLimitEvent: AgentEvent = {
      kind: 'rate_limit',
      provider: 'agy',
      resetsAt: null,
      resetsAtLabel: 'in 2 hours',
      limitType: null,
    };
    let state = applyEvent(emptyTranscript(), rateLimitEvent);
    expect(state.rateLimit).toEqual(rateLimitEvent);

    state = applyEvent(state, { kind: 'user_prompt', id: 'p2', text: 'continue' });
    expect(state.rateLimit).toBeNull();
  });
});

describe('transcript: conversation_reset', () => {
  it('drops prior history but keeps session-level facts (model, commands, effort)', () => {
    const state = applyEvents(emptyTranscript(), [
      {
        kind: 'session_started',
        agentSessionId: 's1',
        model: 'claude-sonnet-5',
        cwd: '/tmp',
        tools: [],
        permissionMode: 'default',
      },
      { kind: 'commands_available', commands: [{ name: 'help', description: '', argumentHint: '', aliases: [] }] },
      { kind: 'effort_changed', effort: 'high' },
      { kind: 'user_prompt', id: 'p1', text: 'hello' },
      { kind: 'text', id: 't1', text: 'hi there' },
      { kind: 'conversation_reset', newConversationId: 's2' },
    ]);

    expect(state.agentSessionId).toBe('s2');
    expect(state.model).toBe('claude-sonnet-5');
    expect(state.commands).toEqual([{ name: 'help', description: '', argumentHint: '', aliases: [] }]);
    expect(state.effort).toBe('high');
    expect(state.items).toEqual([{ type: 'notice', key: 'reset_s2', level: 'info', text: 'Conversation cleared.' }]);
  });
});

describe('modelDisplayName', () => {
  it('returns null when no model is known yet', () => {
    expect(modelDisplayName([], null)).toBeNull();
  });

  it('matches by value and returns the curated display name', () => {
    expect(modelDisplayName([MODEL_OPUS], 'claude-opus-4-8')).toBe('Opus');
  });

  it('matches by resolvedModel when the id is the resolved wire id, not the alias', () => {
    // session_started reports the resolved id, while supportedModels() lists
    // the alias as `value` — this is the case that requires checking both.
    expect(modelDisplayName([MODEL_SONNET], 'claude-sonnet-5')).toBe('Sonnet');
  });

  it('prefers concrete non-default model display name when wire model matches multiple entries', () => {
    const models = [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET];
    expect(modelDisplayName(models, 'claude-opus-5[1m]')).toBe('Opus (1M context)');
  });

  it('displays default model name when model is explicitly default', () => {
    const models = [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET];
    expect(modelDisplayName(models, 'default')).toBe('Default (recommended)');
  });

  it('falls back to the raw id, stripped of a leading claude- prefix, when nothing matches', () => {
    expect(modelDisplayName([], 'claude-sonnet-4-5')).toBe('sonnet-4-5');
    expect(modelDisplayName([], 'Claude Opus 4.1')).toBe('Opus 4.1');
  });

  it('leaves an id with no claude prefix alone when nothing matches', () => {
    expect(modelDisplayName([], 'some-other-vendor-model')).toBe('some-other-vendor-model');
  });
});

describe('resolveCurrentModel', () => {
  it('returns null when nothing is known and no models are listed', () => {
    expect(resolveCurrentModel([], null)).toBeNull();
  });

  it('matches the confirmed model by value', () => {
    expect(resolveCurrentModel([MODEL_OPUS, MODEL_SONNET], 'claude-opus-4-8')).toBe(MODEL_OPUS);
  });

  it('matches by resolvedModel when the id is the resolved wire id, not the alias', () => {
    expect(resolveCurrentModel([MODEL_SONNET], 'claude-sonnet-5')).toBe(MODEL_SONNET);
  });

  it('prefers concrete non-default model when wire model matches multiple entries', () => {
    const models = [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET];
    expect(resolveCurrentModel(models, 'claude-opus-5[1m]')).toBe(MODEL_OPUS_1M);
  });

  it('matches default model when requested explicitly by value', () => {
    const models = [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET];
    expect(resolveCurrentModel(models, 'default')).toBe(MODEL_DEFAULT);
  });

  it('matches concrete model when requested explicitly by value', () => {
    const models = [MODEL_DEFAULT, MODEL_OPUS_1M, MODEL_SONNET];
    expect(resolveCurrentModel(models, 'opus[1m]')).toBe(MODEL_OPUS_1M);
  });

  // agy's `init` line never reports a model (see `normalizeAgyInit`), so a
  // fresh agy session has `model: null` until the user explicitly switches —
  // this is the case that used to leave the picker with no highlighted row
  // and the title bar blank.
  it('falls back to the first listed model when nothing is confirmed yet', () => {
    expect(resolveCurrentModel([MODEL_OPUS, MODEL_SONNET], null)).toBe(MODEL_OPUS);
  });

  it('falls back to the first listed model when the confirmed id matches nothing', () => {
    expect(resolveCurrentModel([MODEL_OPUS, MODEL_SONNET], 'some-unknown-model')).toBe(MODEL_OPUS);
  });
});

describe('transcript: groupIntoTurns', () => {
  it('groups a prompt with the output that follows it, up to the next prompt', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'first' },
      { kind: 'text', id: 't1', text: 'reply one' },
      { kind: 'user_prompt', id: 'u2', text: 'second' },
      { kind: 'text', id: 't2', text: 'reply two' },
    ]);
    const turns = groupIntoTurns(state.items);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.prompt).toMatchObject({ text: 'first' });
    expect(turns[0]!.leaves.map((l) => l.type)).toEqual(['text']);
    expect(turns[1]!.prompt).toMatchObject({ text: 'second' });
    expect(turns[1]!.leaves.map((l) => l.type)).toEqual(['text']);
  });

  it('puts anything before the first prompt into a leading, prompt-less turn', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'notice', level: 'info', text: 'connected' },
      { kind: 'user_prompt', id: 'u1', text: 'go' },
    ]);
    const turns = groupIntoTurns(state.items);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.prompt).toBeNull();
    expect(turns[0]!.leaves.map((l) => l.type)).toEqual(['notice']);
    expect(turns[1]!.prompt).toMatchObject({ text: 'go' });
  });

  it('drops the leading turn entirely when there is nothing before the first prompt', () => {
    const state = applyEvents(emptyTranscript(), [{ kind: 'user_prompt', id: 'u1', text: 'go' }]);
    const turns = groupIntoTurns(state.items);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toMatchObject({ text: 'go' });
  });

  it('keeps a trailing prompt with no output yet as its own turn', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'first' },
      { kind: 'text', id: 't1', text: 'reply' },
      { kind: 'user_prompt', id: 'u2', text: 'still thinking about this one' },
    ]);
    const turns = groupIntoTurns(state.items);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.prompt).toMatchObject({ text: 'still thinking about this one' });
    expect(turns[1]!.leaves).toEqual([]);
  });

  it('returns an empty list for an empty transcript', () => {
    expect(groupIntoTurns([])).toEqual([]);
  });
});

describe('transcript: replay equivalence', () => {
  it('produces the same view whether applied live or replayed at once', () => {
    const events: AgentEvent[] = [
      { kind: 'session_started', agentSessionId: 's1', model: 'm', cwd: '/w', tools: [], permissionMode: null },
      { kind: 'user_prompt', id: 'u', text: 'do it' },
      toolUse('t1', 'Edit', '/a/x.ts'),
      permission('p1', 'Edit'),
      { kind: 'permission_resolved', id: 'p1', decision: 'allow', message: null },
      { kind: 'tool_result', id: 'r', toolUseId: 't1', content: 'ok', truncated: false, isError: false },
      { kind: 'text', id: 'a', text: 'done' },
    ];

    const live = events.reduce(applyEvent, emptyTranscript());
    const replayed = applyEvents(emptyTranscript(), events);
    expect(replayed).toEqual(live);
    expect(replayed.model).toBe('m');
    expect(replayed.agentSessionId).toBe('s1');
  });
});

describe('browser handoff events (PA-178)', () => {
  const request = {
    kind: 'browser_help_request' as const,
    id: 'h1',
    toolUseId: 'call_1',
    browserId: 'pocket-a',
    reason: 'Please sign in',
    url: 'https://example.com/login',
  };

  it('keeps an open request until it is answered', () => {
    let s = applyEvents(emptyTranscript(), [request]);
    expect(s.browserHelp).toEqual([request]);
    // A replay of the same event does not duplicate the card.
    s = applyEvents(s, [request]);
    expect(s.browserHelp).toHaveLength(1);
    s = applyEvents(s, [{ kind: 'browser_help_resolved', id: 'h1', outcome: 'done' }]);
    expect(s.browserHelp).toEqual([]);
  });

  it('drops an open request when the turn ends without an answer (a restart lost it)', () => {
    const s = applyEvents(emptyTranscript(), [
      request,
      { kind: 'turn_complete', stopReason: 'interrupted', isError: false, numTurns: null, durationMs: null, costUsd: null, inputTokens: null, outputTokens: null },
    ]);
    expect(s.browserHelp).toEqual([]);
  });
});

describe('modes and context usage events (PA-184)', () => {
  it('tracks modes_available, mode_changed, and live context_usage', async () => {
    const { formatContextUsage, resolveCurrentMode } = await import('./transcript.js');
    const modes = [
      { id: 'default', name: 'Default', description: 'Ask per settings.' },
      { id: 'plan', name: 'Plan', description: 'Plan before executing.' },
      { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands.' },
    ];
    let s = applyEvents(emptyTranscript(), [
      { kind: 'modes_available', modes },
      { kind: 'mode_changed', mode: 'plan' },
      { kind: 'context_usage', usedTokens: 650117, contextWindow: 1048576 },
    ]);
    expect(s.modes).toEqual(modes);
    expect(s.mode).toBe('plan');
    expect(resolveCurrentMode(s.modes, s.mode)?.name).toBe('Plan');
    expect(s.contextUsage).toEqual({ usedTokens: 650117, contextWindow: 1048576 });

    expect(formatContextUsage({ usedTokens: 650117, contextWindow: 1048576 })).toEqual({
      percent: 62,
      label: '62% of context',
      detail: '650,117 / 1,048,576 tokens (62% of context)',
      level: 'normal',
    });
    expect(formatContextUsage({ usedTokens: 100, contextWindow: 1048576 }).label).toBe('<1% of context');
    expect(formatContextUsage({ usedTokens: 0, contextWindow: 1048576 }).label).toBe('0% of context');
    expect(formatContextUsage({ usedTokens: 800000, contextWindow: 1000000 }).level).toBe('warn');
    expect(formatContextUsage({ usedTokens: 920000, contextWindow: 1000000 }).level).toBe('danger');

    // Conversation reset clears contextUsage while keeping session-level modes/mode.
    s = applyEvent(s, { kind: 'conversation_reset', newConversationId: 'new-conv-1' });
    expect(s.contextUsage).toBeNull();
    expect(s.modes).toEqual(modes);
    expect(s.mode).toBe('plan');
  });
});

describe('PA-191 note & selection prompt context parsing', () => {
  it('parses trailing note & selection context after attached-file notes while keeping rawText verbatim', async () => {
    const { ATTACHED_FILE_NOTE_PREFIX, appendNoteContextToPrompt } = await import('@pocketagent/protocol');
    const withNote = appendNoteContextToPrompt('Refine this section', {
      notePath: 'Projects/Notes4.md',
      selection: {
        notePath: 'Projects/Notes4.md',
        text: 'Selection body line 1\nSelection body line 2',
        startLine: 10,
        endLine: 11,
      },
    });
    const wireText = `${withNote}\n\n${ATTACHED_FILE_NOTE_PREFIX}.pocketagent/uploads/diagram.png]`;

    const state = applyEvent(emptyTranscript(), {
      kind: 'user_prompt',
      id: 'u-note-1',
      text: wireText,
    });
    const item = state.items[0];
    expect(item?.type).toBe('text');
    if (item?.type === 'text') {
      expect(item.text).toBe('Refine this section');
      expect(item.rawText).toBe(withNote);
      expect(item.files).toEqual([{ name: 'diagram.png', path: '.pocketagent/uploads/diagram.png' }]);
      expect(item.noteContext).toEqual({
        notePath: 'Projects/Notes4.md',
        selection: {
          notePath: 'Projects/Notes4.md',
          text: 'Selection body line 1\nSelection body line 2',
          startLine: 10,
          endLine: 11,
        },
      });
    }
  });

  it('parses note context on Pocket Agent prompts that carry attachment metadata', async () => {
    const { appendNoteContextToPrompt } = await import('@pocketagent/protocol');
    const promptWithNote = appendNoteContextToPrompt('Summarize with PDF', {
      notePath: 'Inbox/Brief.md',
      selection: null,
    });

    const state = applyEvent(emptyTranscript(), {
      kind: 'user_prompt',
      id: 'u-note-2',
      text: promptWithNote,
      attachments: [{ name: 'spec.pdf', path: 'artifacts/spec.pdf', size: 1024, mediaType: 'application/pdf' }],
    });
    const item = state.items[0];
    expect(item?.type).toBe('text');
    if (item?.type === 'text') {
      expect(item.text).toBe('Summarize with PDF');
      expect(item.rawText).toBe(promptWithNote);
      expect(item.files).toHaveLength(1);
      expect(item.noteContext).toEqual({ notePath: 'Inbox/Brief.md', selection: null });
    }
  });

  it('parses trailing note & selection context even when coding-agent inline image notes follow it', async () => {
    const {
      ATTACHED_FILE_NOTE_PREFIX,
      ATTACHED_IMAGE_NOTE_PREFIX,
      appendNoteContextToPrompt,
      appendSpokenSummaryInstruction,
    } = await import('@pocketagent/protocol');

    const withNote = appendNoteContextToPrompt('Describe how this diagram fits my note', {
      notePath: 'Architecture/Overview.md',
      selection: {
        notePath: 'Architecture/Overview.md',
        text: '## Data Flow\nDraft section',
        startLine: 5,
        endLine: 6,
      },
    });
    const imageLine = `${ATTACHED_IMAGE_NOTE_PREFIX}.pocketagent/attachments/attachment_1_ab.png]`;
    const wireWithImage = appendSpokenSummaryInstruction(
      `${withNote}\n\n${imageLine}\n${ATTACHED_FILE_NOTE_PREFIX}.pocketagent/attachments/spec.pdf]`,
    );

    const state = applyEvent(emptyTranscript(), {
      kind: 'user_prompt',
      id: 'u-note-img-1',
      text: wireWithImage,
      image: { mediaType: 'image/png', data: 'iVBORw0KGgo=' },
    });
    const item = state.items[0];
    expect(item?.type).toBe('text');
    if (item?.type === 'text') {
      expect(item.text).toBe(`Describe how this diagram fits my note\n\n${imageLine}`);
      expect(item.text).not.toContain('[Current note:');
      expect(item.text).not.toContain('[Selected text:');
      expect(item.rawText).toBe(`${withNote}\n\n${imageLine}`);
      expect(item.files).toEqual([{ name: 'spec.pdf', path: '.pocketagent/attachments/spec.pdf' }]);
      expect(item.noteContext).toEqual({
        notePath: 'Architecture/Overview.md',
        selection: {
          notePath: 'Architecture/Overview.md',
          text: '## Data Flow\nDraft section',
          startLine: 5,
          endLine: 6,
        },
      });
    }
  });

  it('folds page_delta events into collapsible PageDeltaItem cards (PA-215)', () => {
    const state = applyEvent(emptyTranscript(), {
      kind: 'page_delta',
      id: 'pd-1',
      source: 'dom',
      tabId: 42,
      url: 'https://interview.example.com/room',
      title: 'Interview Room',
      seq: 3,
      capturedAt: 1_700_000_000_000,
      added: [{ key: 'msg:1', tag: 'p', text: 'Explain consistent hashing.' }],
      updated: [],
      removedKeys: [],
    });
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toEqual({
      type: 'page_delta',
      key: 'pd_pd-1',
      source: 'dom',
      tabId: 42,
      url: 'https://interview.example.com/room',
      title: 'Interview Room',
      capturedAt: 1_700_000_000_000,
      added: [{ key: 'msg:1', tag: 'p', text: 'Explain consistent hashing.' }],
      updated: [],
      removedKeys: [],
    });
  });

  it('folds tab-audio and mic page_delta events with speaker tags (PA-216)', () => {
    let state = applyEvent(emptyTranscript(), {
      kind: 'page_delta',
      id: 'pd-audio-1',
      source: 'tab-audio',
      speaker: 'other',
      tabId: 42,
      url: 'https://meet.example.com/call',
      seq: 1,
      capturedAt: 1_700_000_001_000,
      added: [],
      updated: [],
      removedKeys: [],
      text: 'How does Raft elect a leader?',
    });
    state = applyEvent(state, {
      kind: 'page_delta',
      id: 'pd-mic-1',
      source: 'mic',
      speaker: 'user',
      tabId: 42,
      url: 'https://meet.example.com/call',
      seq: 2,
      capturedAt: 1_700_000_002_000,
      added: [],
      updated: [],
      removedKeys: [],
      text: 'It uses randomized election timeouts.',
    });
    expect(state.items).toHaveLength(2);
    expect(state.items[0]).toMatchObject({
      type: 'page_delta',
      source: 'tab-audio',
      speaker: 'other',
      text: 'How does Raft elect a leader?',
    });
    expect(state.items[1]).toMatchObject({
      type: 'page_delta',
      source: 'mic',
      speaker: 'user',
      text: 'It uses randomized election timeouts.',
    });
  });

  it('preserves multi-tab labels and regionLabel on page_delta events (PA-217)', () => {
    let state = applyEvent(emptyTranscript(), {
      kind: 'page_delta',
      id: 'pd-tab1',
      source: 'dom',
      tabId: 101,
      url: 'https://tab1.example/chat',
      title: 'Interview Chat',
      regionLabel: 'section#feed',
      seq: 1,
      capturedAt: 1_700_000_003_000,
      added: [{ key: 'm1', tag: 'p', text: 'What is MVCC?' }],
      updated: [],
      removedKeys: [],
    });
    state = applyEvent(state, {
      kind: 'page_delta',
      id: 'pd-tab2',
      source: 'dom',
      tabId: 202,
      url: 'https://tab2.example/pad',
      title: 'Coding Whiteboard',
      seq: 1,
      capturedAt: 1_700_000_004_000,
      added: [{ key: 'w1', tag: 'p', text: 'Explain B-trees.' }],
      updated: [],
      removedKeys: [],
    });
    expect(state.items).toHaveLength(2);
    expect(state.items[0]).toMatchObject({
      type: 'page_delta',
      tabId: 101,
      title: 'Interview Chat',
      regionLabel: 'section#feed',
    });
    expect(state.items[1]).toMatchObject({
      type: 'page_delta',
      tabId: 202,
      title: 'Coding Whiteboard',
    });
  });

  it('tracks promptSuggestion and clears it on user_prompt, new turn output, and conversation_reset (PA-239)', () => {
    let state = emptyTranscript();
    expect(state.promptSuggestion).toBeNull();

    state = applyEvent(state, { kind: 'prompt_suggestion', suggestion: '  Run pnpm test  ' });
    expect(state.promptSuggestion).toBe('Run pnpm test');

    // Empty/whitespace suggestion is ignored
    state = applyEvent(state, { kind: 'prompt_suggestion', suggestion: '   ' });
    expect(state.promptSuggestion).toBe('Run pnpm test');

    // user_prompt clears the suggestion
    state = applyEvent(state, { kind: 'user_prompt', id: 'u1', text: 'Run pnpm test' });
    expect(state.promptSuggestion).toBeNull();

    // New suggestion after turn_complete
    state = applyEvent(state, {
      kind: 'turn_complete',
      stopReason: null,
      isError: false,
      numTurns: 1,
      durationMs: 10,
      costUsd: 0,
      inputTokens: 1,
      outputTokens: 1,
    });
    state = applyEvent(state, { kind: 'prompt_suggestion', suggestion: 'Commit the changes' });
    expect(state.promptSuggestion).toBe('Commit the changes');

    // Assistant turn output (e.g. background-task wake) clears suggestion
    state = applyEvent(state, { kind: 'text_delta', id: 'sd_0', text: 'Background task finished' });
    expect(state.promptSuggestion).toBeNull();

    // conversation_reset clears suggestion
    state = applyEvent(state, { kind: 'prompt_suggestion', suggestion: 'Start next task' });
    expect(state.promptSuggestion).toBe('Start next task');
    state = applyEvent(state, { kind: 'conversation_reset', newConversationId: 'conv-next' });
    expect(state.promptSuggestion).toBeNull();
  });
});

describe('transcript: follow-up suggestions (PA-240)', () => {
  it('attaches turn_suggestions to the matching turn item by turnId', () => {
    let state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'First' },
      { kind: 'text', id: 'a1', text: 'Reply 1' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 100,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        turnId: 'turn_1',
      },
      { kind: 'user_prompt', id: 'u2', text: 'Second' },
      { kind: 'text', id: 'a2', text: 'Reply 2' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 120,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        turnId: 'turn_2',
      },
    ]);

    state = applyEvent(state, {
      kind: 'turn_suggestions',
      turnId: 'turn_2',
      suggestions: ['Show an example', 'Compare options'],
    });

    const turns = state.items.filter((i) => i.type === 'turn');
    expect(turns).toHaveLength(2);
    expect(turns[0]!.suggestions).toBeUndefined();
    expect(turns[1]!.suggestions).toEqual(['Show an example', 'Compare options']);
  });

  it('ignores turn_suggestions with unknown turnId or empty list and preserves turn_complete.suggestions', () => {
    let state = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u1', text: 'Hello' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 50,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        turnId: 'turn_1',
        suggestions: ['Initial chip'],
      },
    ]);

    state = applyEvent(state, {
      kind: 'turn_suggestions',
      turnId: 'turn_other',
      suggestions: ['Wrong turn'],
    });
    state = applyEvent(state, {
      kind: 'turn_suggestions',
      turnId: 'turn_1',
      suggestions: [],
    });

    const turns = state.items.filter((i) => i.type === 'turn');
    expect(turns[0]!.suggestions).toEqual(['Initial chip']);
  });
});

describe('repeated tool_use ids', () => {
  it('updates the card it already opened instead of adding a second one', () => {
    const state = applyEvents(emptyTranscript(), [
      { kind: 'tool_use', id: 'g1', name: 'imageGeneration', input: {}, summary: 'Generate image', filePath: null },
      { kind: 'tool_use', id: 'g1', name: 'imageGeneration', input: { prompt: 'p' }, summary: 'Generate image', filePath: null },
      {
        kind: 'tool_result',
        id: 'r1',
        toolUseId: 'g1',
        content: 'Saved',
        truncated: false,
        isError: false,
        image: { mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      },
    ]);
    const tools = state.items.filter((i) => i.type === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ input: { prompt: 'p' }, result: 'Saved', resultImage: { mediaType: 'image/png' } });
  });
});
