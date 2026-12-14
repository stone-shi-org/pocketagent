import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentEvent } from '@pocketagent/protocol';
import { emptyTranscript, type TranscriptState } from '../agent/transcript.js';

vi.mock('../agent/markdown.js', () => ({
  renderMarkdown: (text: string) => text,
}));

import { Transcript } from './Transcript.js';
import {
  acceptPlannerStreamDelta,
  applyPlannerStreamEvent,
  createPlannerEventDeduper,
  eventKey,
  foldPlannerHistoryAndBuffer,
  type PlannerEventDeduper,
  type PlannerStreamSource,
} from './PlannerChatPane.js';

function simulateStreamEvent(
  deduper: PlannerEventDeduper,
  state: TranscriptState,
  event: AgentEvent,
  source: PlannerStreamSource,
  activeStreamCount: number,
): TranscriptState {
  if (!acceptPlannerStreamDelta(deduper, event, source, activeStreamCount)) {
    return state;
  }
  const info = eventKey(event);
  if (info) {
    if (deduper.seenPermanentKeys.has(info.key)) {
      return state;
    }
    deduper.seenPermanentKeys.add(info.key);
  }
  return applyPlannerStreamEvent(state, event);
}

describe('PlannerChatPane live stream & history-buffer deduplication', () => {
  it('ignores lagging observer text_delta after active stream closes before observer drains, preventing duplicate streaming text below FollowUpChips', () => {
    const deduper = createPlannerEventDeduper();
    let state = emptyTranscript();

    const userPrompt: AgentEvent = { kind: 'user_prompt', id: 'u1', text: 'Check repos' };
    const delta1: AgentEvent = { kind: 'text_delta', id: 'blk_1', text: 'Re-checked all ' };
    const delta2: AgentEvent = { kind: 'text_delta', id: 'blk_1', text: '16 workspaces.' };
    const finalText: AgentEvent = {
      kind: 'text',
      id: 'txt_1',
      text: 'Re-checked all 16 workspaces.',
    };
    const turnComplete: AgentEvent = {
      kind: 'turn_complete',
      stopReason: 'end_turn',
      isError: false,
      numTurns: null,
      durationMs: 19400,
      costUsd: null,
      inputTokens: 127877,
      outputTokens: 612,
      completedAt: 1_700_000_000_000,
      turnId: 'turn_1',
    };
    const turnSuggestions: AgentEvent = {
      kind: 'turn_suggestions',
      turnId: 'turn_1',
      suggestions: ['Pull live-stt', 'Show epic/pa-295'],
    };

    // Active POST stream completes the turn and closes (`activeStreamCount` -> 0).
    for (const ev of [userPrompt, delta1, delta2, finalText, turnComplete]) {
      state = simulateStreamEvent(deduper, state, ev, 'active', 1);
    }

    // Lagging observer SSE stream delivers buffered deltas, finalized text, and
    // turn_complete after activeStreamCount has already dropped to 0, followed
    // by async turn_suggestions.
    for (const ev of [delta1, delta2, finalText, turnComplete, turnSuggestions]) {
      state = simulateStreamEvent(deduper, state, ev, 'observer', 0);
    }

    expect(state.busy).toBe(false);
    expect(state.items.filter((i) => i.type === 'text' && i.streaming)).toHaveLength(0);
    expect(state.items.map((i) => i.type)).toEqual(['text', 'text', 'turn']);

    const html = renderToStaticMarkup(<Transcript state={state} onSelectPrompt={() => {}} />);
    expect(html).not.toContain('answer streaming');
    expect(html).not.toContain('data-streaming="true"');
    expect(html).toContain('Pull live-stt');
    expect(html.indexOf('Re-checked all 16 workspaces.')).toBeLessThan(html.indexOf('Pull live-stt'));
  });

  it('drops observer deltas from turn 1 even if turn 2 is already active and busy', () => {
    const deduper = createPlannerEventDeduper();
    let state = emptyTranscript();

    const turn1Delta: AgentEvent = { kind: 'text_delta', id: 'blk_turn1', text: 'Turn 1 answer' };
    const turn1Text: AgentEvent = { kind: 'text', id: 'txt_turn1', text: 'Turn 1 answer' };
    const turn1Complete: AgentEvent = {
      kind: 'turn_complete',
      stopReason: 'end_turn',
      isError: false,
      numTurns: null,
      durationMs: 100,
      costUsd: null,
      inputTokens: 10,
      outputTokens: 5,
      completedAt: 1_700_000_000_100,
      turnId: 'turn_1',
    };

    for (const ev of [
      { kind: 'user_prompt', id: 'u1', text: 'First' } satisfies AgentEvent,
      turn1Delta,
      turn1Text,
      turn1Complete,
    ]) {
      state = simulateStreamEvent(deduper, state, ev, 'active', 1);
    }

    // Background Turn 2 starts on observer (`activeStreamCount === 0`, `busy === true`).
    state = simulateStreamEvent(
      deduper,
      state,
      { kind: 'user_prompt', id: 'u2', text: 'Second' },
      'observer',
      0,
    );
    expect(state.busy).toBe(true);

    // Delayed observer delta from Turn 1 is still rejected via `activeDeltaIds`.
    state = simulateStreamEvent(deduper, state, turn1Delta, 'observer', 0);
    expect(state.items.filter((i) => i.type === 'text' && i.streaming)).toHaveLength(0);
  });

  it('drops idle delta events in applyPlannerStreamEvent when no turn is busy', () => {
    let state = emptyTranscript();
    state = applyPlannerStreamEvent(state, { kind: 'text_delta', id: 'orphan', text: 'Stale' });
    state = applyPlannerStreamEvent(state, { kind: 'thinking_delta', id: 'orphan_k', text: 'Hmm' });
    expect(state.items).toHaveLength(0);
  });

  it('skips superseded buffered deltas during history reload while preserving live deltas for an active turn', () => {
    const deduper = createPlannerEventDeduper();
    const historyEvents: AgentEvent[] = [
      { kind: 'user_prompt', id: 'u1', text: 'First' },
      { kind: 'thinking', id: 'k1', text: 'Thought' },
      { kind: 'text', id: 't1', text: 'Final answer' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 500,
        costUsd: null,
        inputTokens: 20,
        outputTokens: 10,
        completedAt: 1_700_000_000_200,
        turnId: 'turn_1',
      },
      { kind: 'user_prompt', id: 'u2', text: 'Follow up' },
    ];

    const bufferedEvents: AgentEvent[] = [
      { kind: 'thinking_delta', id: 'bk1', text: 'Thought' },
      { kind: 'text_delta', id: 'b1', text: 'Final answer' },
      { kind: 'thinking', id: 'k1', text: 'Thought' },
      { kind: 'text', id: 't1', text: 'Final answer' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 500,
        costUsd: null,
        inputTokens: 20,
        outputTokens: 10,
        completedAt: 1_700_000_000_200,
        turnId: 'turn_1',
      },
      { kind: 'user_prompt', id: 'u2', text: 'Follow up' },
      { kind: 'text_delta', id: 'b2', text: 'Live turn 2 delta' },
    ];

    const result = foldPlannerHistoryAndBuffer(deduper, historyEvents, bufferedEvents);
    expect(result.busy).toBe(true);
    const streamingItems = result.items.filter((i) => 'streaming' in i && i.streaming);
    expect(streamingItems).toHaveLength(1);
    expect(streamingItems[0]).toMatchObject({
      type: 'text',
      key: 'stream_b2',
      text: 'Live turn 2 delta',
      streaming: true,
    });
  });

  it('drops buffered deltas when history already completed the turn even before terminal event arrives in buffer', () => {
    const deduper = createPlannerEventDeduper();
    const historyEvents: AgentEvent[] = [
      { kind: 'user_prompt', id: 'u1', text: 'First' },
      { kind: 'text', id: 't1', text: 'Done' },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        isError: false,
        numTurns: null,
        durationMs: 200,
        costUsd: null,
        inputTokens: 10,
        outputTokens: 5,
        completedAt: 1_700_000_000_300,
        turnId: 'turn_1',
      },
    ];
    const bufferedEvents: AgentEvent[] = [
      { kind: 'text_delta', id: 'b1', text: 'Done' },
    ];

    const result = foldPlannerHistoryAndBuffer(deduper, historyEvents, bufferedEvents);
    expect(result.busy).toBe(false);
    expect(result.items.filter((i) => 'streaming' in i && i.streaming)).toHaveLength(0);
    expect(result.items.map((i) => i.type)).toEqual(['text', 'text', 'turn']);
  });
});
