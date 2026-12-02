import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@pocketagent/protocol';
import { EventBuffer } from '../src/terminal/event-buffer.js';

const text = (t: string): AgentEvent => ({ kind: 'text', id: t, text: t });

describe('EventBuffer', () => {
  it('assigns increasing sequence numbers from 1', () => {
    const buffer = new EventBuffer(100_000);
    expect(buffer.append(text('a')).seq).toBe(1);
    expect(buffer.append(text('b')).seq).toBe(2);
    expect(buffer.getLastSeq()).toBe(2);
  });

  it('replays everything for a fresh attach', () => {
    const buffer = new EventBuffer(100_000);
    buffer.append(text('one'));
    buffer.append(text('two'));

    const replay = buffer.replayAfter(0);
    expect(replay.events).toHaveLength(2);
    expect(replay.toSeq).toBe(2);
    expect(replay.truncated).toBe(false);
  });

  it('replays only the gap after a reconnect', () => {
    const buffer = new EventBuffer(100_000);
    buffer.append(text('one'));
    buffer.append(text('two'));
    buffer.append(text('three'));

    const replay = buffer.replayAfter(1);
    expect(replay.events.map((e) => e.seq)).toEqual([2, 3]);
    expect(replay.fromSeq).toBe(1);
    expect(replay.truncated).toBe(false);
  });

  it('returns nothing when the client is already current', () => {
    const buffer = new EventBuffer(100_000);
    buffer.append(text('one'));
    expect(buffer.replayAfter(1).events).toEqual([]);
  });

  it('evicts oldest events once over the byte budget', () => {
    const buffer = new EventBuffer(2000);
    for (let i = 0; i < 200; i++) buffer.append(text(`event-${i}-${'x'.repeat(50)}`));

    expect(buffer.getByteLength()).toBeLessThanOrEqual(2000);
    expect(buffer.getDropped()).toBeGreaterThan(0);
    expect(buffer.getFirstSeq()).toBeGreaterThan(1);
  });

  it('flags a replay whose starting point was evicted', () => {
    const buffer = new EventBuffer(1000);
    for (let i = 0; i < 100; i++) buffer.append(text(`e${i}-${'y'.repeat(40)}`));

    const replay = buffer.replayAfter(1);
    expect(replay.truncated).toBe(true);
    expect(replay.events.length).toBeGreaterThan(0);
    expect(replay.toSeq).toBe(buffer.getLastSeq());
  });

  it('keeps the most recent event even when it alone exceeds the budget', () => {
    const buffer = new EventBuffer(200);
    buffer.append(text('small'));
    buffer.append(text('B'.repeat(2000)));

    const replay = buffer.replayAfter(0);
    expect(replay.events).toHaveLength(1);
    expect(replay.truncated).toBe(true);
  });

  it('finds pending approvals by kind so a reconnect can re-surface them', () => {
    const buffer = new EventBuffer(100_000);
    buffer.append(text('hello'));
    buffer.append({
      kind: 'permission_request',
      id: 'p1',
      toolName: 'Write',
      input: {},
      title: 'Allow Write?',
      displayName: null,
      filePath: null,
      reason: null,
      canAllowForSession: true,
      questions: null,
    });

    const found = buffer.findByKind('permission_request');
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe('p1');
  });

  it('bounds memory under sustained event volume', () => {
    const buffer = new EventBuffer(8192);
    for (let i = 0; i < 20_000; i++) buffer.append(text(`line ${i}`));
    expect(buffer.getByteLength()).toBeLessThanOrEqual(8192);
    const last = buffer.replayAfter(0).events.at(-1);
    expect((last?.event as { text: string }).text).toBe('line 19999');
  });

  it('coalesces consecutive streaming deltas and slices exact suffixes for mid-stream reconnects', () => {
    const buffer = new EventBuffer(100_000);
    buffer.append({ kind: 'user_prompt', id: 'u1', text: 'hi' }); // seq 1
    const d1 = buffer.append({ kind: 'text_delta', id: 'sd_0', text: 'Hel' }); // seq 2
    const d2 = buffer.append({ kind: 'text_delta', id: 'sd_0', text: 'lo, ' }); // seq 3
    const d3 = buffer.append({ kind: 'text_delta', id: 'sd_0', text: 'world!' }); // seq 4

    // Live append still returns each original delta with its own monotonic seq.
    expect(d1).toEqual({ seq: 2, event: { kind: 'text_delta', id: 'sd_0', text: 'Hel' } });
    expect(d2).toEqual({ seq: 3, event: { kind: 'text_delta', id: 'sd_0', text: 'lo, ' } });
    expect(d3).toEqual({ seq: 4, event: { kind: 'text_delta', id: 'sd_0', text: 'world!' } });

    // Fresh attach gets one coalesced delta frame instead of three.
    const full = buffer.replayAfter(0);
    expect(full.truncated).toBe(false);
    expect(full.events).toEqual([
      { seq: 1, event: { kind: 'user_prompt', id: 'u1', text: 'hi' } },
      { seq: 4, event: { kind: 'text_delta', id: 'sd_0', text: 'Hello, world!' } },
    ]);

    // Client that already saw seq 2 ("Hel") gets only the unseen suffix ("lo, world!").
    const mid1 = buffer.replayAfter(2);
    expect(mid1.truncated).toBe(false);
    expect(mid1.fromSeq).toBe(2);
    expect(mid1.toSeq).toBe(4);
    expect(mid1.events).toEqual([
      { seq: 4, event: { kind: 'text_delta', id: 'sd_0', text: 'lo, world!' } },
    ]);

    // Client that already saw seq 3 ("Hello, ") gets only "world!".
    const mid2 = buffer.replayAfter(3);
    expect(mid2.truncated).toBe(false);
    expect(mid2.events).toEqual([
      { seq: 4, event: { kind: 'text_delta', id: 'sd_0', text: 'world!' } },
    ]);

    // Client already at seq 4 gets nothing.
    expect(buffer.replayAfter(4).events).toEqual([]);
  });

  it('prunes superseded deltas on text, thinking, and turn_complete without flagging truncation', () => {
    const buffer = new EventBuffer(8192);
    // Start with a delta at seq 1 to verify lossless pruning never fakes truncation.
    for (let i = 0; i < 500; i++) {
      buffer.append({ kind: 'thinking_delta', id: 'th_0', text: 'ab' });
    }
    const bytesWhileStreaming = buffer.getByteLength();
    buffer.append({ kind: 'thinking', id: 'th_final', text: 'ab'.repeat(500) });

    for (let i = 0; i < 500; i++) {
      buffer.append({ kind: 'text_delta', id: 'tx_0', text: 'cd' });
    }
    buffer.append({ kind: 'text', id: 'tx_final', text: 'cd'.repeat(500) });

    // An orphaned delta before turn_complete is also pruned on turn_complete.
    buffer.append({ kind: 'text_delta', id: 'tx_orphan', text: 'half' });
    buffer.append({
      kind: 'turn_complete',
      stopReason: 'end_turn',
      isError: false,
      numTurns: 1,
      durationMs: 100,
      costUsd: null,
      inputTokens: 10,
      outputTokens: 20,
    });

    expect(bytesWhileStreaming).toBeLessThan(2000);
    expect(buffer.getDropped()).toBe(0);

    const fresh = buffer.replayAfter(0);
    expect(fresh.truncated).toBe(false);
    expect(fresh.fromSeq).toBe(0);
    expect(fresh.events.map((e) => e.event.kind)).toEqual(['thinking', 'text', 'turn_complete']);

    // Reconnecting from mid-stream seq 250 sees the completed blocks contiguously.
    const mid = buffer.replayAfter(250);
    expect(mid.truncated).toBe(false);
    expect(mid.fromSeq).toBe(250);
    expect(mid.events.map((e) => e.event.kind)).toEqual(['thinking', 'text', 'turn_complete']);
  });

  it('deduplicates REPLACE-semantics metadata snapshots without flagging truncation', () => {
    const buffer = new EventBuffer(100_000);
    buffer.append({ kind: 'context_usage', usedTokens: 100, contextWindow: 1000 });
    buffer.append(text('hello'));
    buffer.append({ kind: 'context_usage', usedTokens: 250, contextWindow: 1000 });
    buffer.append({ kind: 'context_usage', usedTokens: 400, contextWindow: 1000 });

    const replay = buffer.replayAfter(0);
    expect(replay.truncated).toBe(false);
    expect(buffer.getDropped()).toBe(0);
    expect(replay.events.map((e) => e.event)).toEqual([
      text('hello'),
      { kind: 'context_usage', usedTokens: 400, contextWindow: 1000 },
    ]);
  });

  it('sheds inline base64 images under budget pressure before evicting earlier messages', () => {
    const buffer = new EventBuffer(2000);
    buffer.append(text('earlier turn'));
    const promptWithImage: AgentEvent = {
      kind: 'user_prompt',
      id: 'u_img',
      text: 'look at this\n\n[Attached image saved to: .pocketagent/attachments/shot.png]',
      image: { mediaType: 'image/png', data: 'A'.repeat(4000) },
    };
    const emitted = buffer.append(promptWithImage);

    // Live emission still carries the image; the replay ring shed it to avoid
    // evicting 'earlier turn'.
    expect((emitted.event as Extract<AgentEvent, { kind: 'user_prompt' }>).image).toBeDefined();
    expect(buffer.getDropped()).toBe(0);
    expect(buffer.getByteLength()).toBeLessThanOrEqual(2000);

    const replay = buffer.replayAfter(0);
    expect(replay.truncated).toBe(false);
    expect(replay.events).toHaveLength(2);
    expect(replay.events[0]?.event).toEqual(text('earlier turn'));
    expect(replay.events[1]?.event).toEqual({
      kind: 'user_prompt',
      id: 'u_img',
      text: 'look at this\n\n[Attached image saved to: .pocketagent/attachments/shot.png]',
    });
  });

  it('keeps inline images intact for replay when within the byte budget', () => {
    const buffer = new EventBuffer(100_000);
    const image = { mediaType: 'image/png' as const, data: 'AAAA' };
    buffer.append({ kind: 'user_prompt', id: 'u1', text: 'check', image });

    const replay = buffer.replayAfter(0);
    expect(replay.truncated).toBe(false);
    expect(replay.events[0]?.event).toMatchObject({ kind: 'user_prompt', image });
  });

  it('keeps truncated fromSeq anchored to the eviction watermark as streaming deltas arrive', () => {
    const buffer = new EventBuffer(600);
    // `text()` puts its argument in both `id` and `text`, so 300 chars ≈ 640 B.
    buffer.append(text('x'.repeat(300))); // seq 1
    buffer.append({ kind: 'text_delta', id: 'sd_0', text: 'a' }); // seq 2 -> evicts seq 1
    const firstWatermark = buffer.replayAfter(0).fromSeq;
    expect(buffer.replayAfter(0).truncated).toBe(true);
    expect(firstWatermark).toBe(1);

    // Growing the coalesced streaming block at the head of the buffer advances
    // its latest `seq` (2 -> 4) without evicting anything else, so `fromSeq`
    // must remain anchored at the eviction watermark (1).
    buffer.append({ kind: 'text_delta', id: 'sd_0', text: 'b' }); // seq 3
    buffer.append({ kind: 'text_delta', id: 'sd_0', text: 'c' }); // seq 4
    const afterDelta = buffer.replayAfter(0);
    expect(afterDelta.truncated).toBe(true);
    expect(afterDelta.fromSeq).toBe(firstWatermark);
    expect(afterDelta.toSeq).toBe(4);
  });
});
