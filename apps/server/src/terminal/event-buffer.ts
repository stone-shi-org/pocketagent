import type { AgentEvent, AgentReplayPayload, SequencedAgentEvent } from '@pocketagent/protocol';

type StreamingDeltaKind = 'text_delta' | 'thinking_delta';

/**
 * Snapshot-style metadata events with REPLACE semantics in the transcript
 * reducer: only the latest instance affects rendered state, so an older copy
 * in the replay ring can be dropped whenever a newer one arrives.
 */
const REPLACEABLE_KINDS: ReadonlySet<AgentEvent['kind']> = new Set([
  'commands_available',
  'models_available',
  'modes_available',
  'context_usage',
]);

interface RegularEntry {
  streaming: false;
  seq: number;
  event: AgentEvent;
  bytes: number;
}

interface StreamingDeltaEntry {
  streaming: true;
  kind: StreamingDeltaKind;
  id: string;
  firstSeq: number;
  seq: number;
  text: string;
  /** Parallel arrays tracking the cumulative UTF-16 offset after each chunk's seq. */
  seqs: number[];
  endOffsets: number[];
  bytes: number;
}

type BufferEntry = RegularEntry | StreamingDeltaEntry;

function isStreamingDelta(
  event: AgentEvent,
): event is Extract<AgentEvent, { kind: StreamingDeltaKind }> {
  return event.kind === 'text_delta' || event.kind === 'thinking_delta';
}

function stripInlineImage(event: AgentEvent): AgentEvent | null {
  if (event.kind === 'user_prompt' && event.image !== undefined) {
    const rest = { ...event };
    delete rest.image;
    return rest;
  }
  if (event.kind === 'tool_result' && event.image !== undefined) {
    const rest = { ...event };
    delete rest.image;
    return rest;
  }
  return null;
}

function serializedBytes(entry: SequencedAgentEvent): number {
  return Buffer.byteLength(JSON.stringify(entry), 'utf8');
}

function materializeStreamingEvent(entry: StreamingDeltaEntry, text: string): AgentEvent {
  return entry.kind === 'text_delta'
    ? { kind: 'text_delta', id: entry.id, text }
    : { kind: 'thinking_delta', id: entry.id, text };
}

/**
 * Bounded, sequence-numbered ring of normalized agent events.
 *
 * The structured analogue of OutputBuffer. Replay is cleaner here than in the
 * terminal case: events are self-contained, so a truncated replay loses old
 * messages but can never corrupt the rendering of the ones that remain — there
 * is no mid-escape-sequence hazard.
 *
 * To avoid blowing the byte budget on streaming noise:
 * - Consecutive `text_delta` / `thinking_delta` chunks for the same block are
 *   coalesced in place with per-seq offset checkpoints so mid-stream reconnects
 *   still slice the exact unseen suffix without duplicating text.
 * - Superseded streaming deltas are pruned as soon as the finalized `text`,
 *   `thinking`, `turn_complete`, or `conversation_reset` event arrives, and
 *   REPLACE-semantics metadata snapshots (`commands_available`,
 *   `models_available`, `modes_available`, `context_usage`) keep only their
 *   latest value. Lossless compaction never sets `truncated`.
 * - Under byte pressure, bulky inline base64 images are shed from older
 *   buffered messages before whole messages are evicted.
 */
export class EventBuffer {
  private entries: BufferEntry[] = [];
  private totalBytes = 0;
  private lastSeq = 0;
  private dropped = 0;
  /** Highest sequence number evicted for capacity (lossless compaction never advances this). */
  private evictedThroughSeq = 0;
  /** Optional transform applied before buffering/returning an event (e.g. augmenting `commands_available`). */
  private eventTransform: ((event: AgentEvent) => AgentEvent) | null = null;

  constructor(private readonly maxBytes: number) {
    if (maxBytes <= 0) throw new Error('maxBytes must be positive');
  }

  /**
   * Install an optional pure transform run on every event as it enters the
   * buffer (PA-232). Because every structured session emits the returned
   * `entry.event`, a single hook here keeps live frames, `replayAfter()`, and
   * write-through caches in lockstep.
   */
  setEventTransform(transform: ((event: AgentEvent) => AgentEvent) | null): void {
    this.eventTransform = transform;
  }

  append(rawEvent: AgentEvent): SequencedAgentEvent {
    const event = this.eventTransform ? this.eventTransform(rawEvent) : rawEvent;
    const seq = ++this.lastSeq;
    const entry: SequencedAgentEvent = { seq, event };

    if (isStreamingDelta(event)) {
      const tail = this.entries[this.entries.length - 1];
      if (tail && tail.streaming && tail.kind === event.kind && tail.id === event.id) {
        const seqDelta = String(seq).length - String(tail.seq).length;
        // `JSON.stringify(chunk)` wraps in two ASCII quotes (`"`…`"`); removing
        // them yields the exact UTF-8 byte delta of extending `tail.text`.
        const chunkBytes = Buffer.byteLength(JSON.stringify(event.text), 'utf8') - 2;
        const deltaBytes = chunkBytes + seqDelta;
        tail.text += event.text;
        tail.seq = seq;
        tail.seqs.push(seq);
        tail.endOffsets.push(tail.text.length);
        tail.bytes += deltaBytes;
        this.totalBytes += deltaBytes;
      } else {
        const bytes = serializedBytes(entry);
        this.entries.push({
          streaming: true,
          kind: event.kind,
          id: event.id,
          firstSeq: seq,
          seq,
          text: event.text,
          seqs: [seq],
          endOffsets: [event.text.length],
          bytes,
        });
        this.totalBytes += bytes;
      }
      this.evict();
      return entry;
    }

    this.compactBeforeAppend(event.kind);

    const bytes = serializedBytes(entry);
    this.entries.push({ streaming: false, seq, event, bytes });
    this.totalBytes += bytes;
    this.evict();
    return entry;
  }

  /** Remove buffered entries made redundant by the incoming event (lossless: never sets `truncated`). */
  private compactBeforeAppend(kind: AgentEvent['kind']): void {
    if (kind === 'text') {
      this.removeWhere((e) => e.streaming && e.kind === 'text_delta');
    } else if (kind === 'thinking') {
      this.removeWhere((e) => e.streaming && e.kind === 'thinking_delta');
    } else if (kind === 'turn_complete' || kind === 'conversation_reset') {
      this.removeWhere((e) => e.streaming);
    } else if (REPLACEABLE_KINDS.has(kind)) {
      this.removeWhere((e) => !e.streaming && e.event.kind === kind);
    }
  }

  private removeWhere(predicate: (entry: BufferEntry) => boolean): void {
    let write = 0;
    for (let read = 0; read < this.entries.length; read++) {
      const item = this.entries[read]!;
      if (predicate(item)) {
        this.totalBytes -= item.bytes;
      } else {
        if (write !== read) this.entries[write] = item;
        write++;
      }
    }
    this.entries.length = write;
  }

  private evict(): void {
    // First shed bulky inline base64 images from oldest events so a few large
    // screenshots do not force whole earlier messages out of the replay ring
    // (the files remain saved on disk under `.pocketagent/attachments/`).
    if (this.totalBytes > this.maxBytes) {
      for (const item of this.entries) {
        if (this.totalBytes <= this.maxBytes) break;
        if (item.streaming) continue;
        const stripped = stripInlineImage(item.event);
        if (!stripped) continue;
        const nextBytes = serializedBytes({ seq: item.seq, event: stripped });
        this.totalBytes += nextBytes - item.bytes;
        item.event = stripped;
        item.bytes = nextBytes;
      }
    }

    // Keep at least one event so the most recent state is never lost outright.
    while (this.totalBytes > this.maxBytes && this.entries.length > 1) {
      const removed = this.entries.shift()!;
      this.totalBytes -= removed.bytes;
      this.dropped++;
      this.evictedThroughSeq = Math.max(this.evictedThroughSeq, removed.seq);
    }
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  getFirstSeq(): number {
    const first = this.entries[0];
    if (!first) return this.lastSeq + 1;
    return first.streaming ? first.firstSeq : first.seq;
  }

  getDropped(): number {
    return this.dropped;
  }

  getByteLength(): number {
    return this.totalBytes;
  }

  /** Every event after `afterSeq`, with a flag when older ones were evicted. */
  replayAfter(afterSeq: number): AgentReplayPayload {
    const from = Math.max(0, afterSeq);
    const truncated = this.evictedThroughSeq > 0 && from < this.evictedThroughSeq;

    if (from >= this.lastSeq) {
      return { events: [], fromSeq: this.lastSeq, toSeq: this.lastSeq, truncated: false };
    }

    const selected: SequencedAgentEvent[] = [];
    for (const item of this.entries) {
      if (item.seq <= from) continue;
      if (!item.streaming) {
        selected.push({ seq: item.seq, event: item.event });
        continue;
      }
      if (from < item.firstSeq) {
        selected.push({
          seq: item.seq,
          event: materializeStreamingEvent(item, item.text),
        });
        continue;
      }
      // Mid-stream reconnect: binary-search the last chunk the client already
      // saw and send only the remaining suffix as one delta frame.
      let lo = 0;
      let hi = item.seqs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (item.seqs[mid]! <= from) lo = mid;
        else hi = mid - 1;
      }
      const remaining = item.text.slice(item.endOffsets[lo]!);
      if (remaining.length > 0) {
        selected.push({
          seq: item.seq,
          event: materializeStreamingEvent(item, remaining),
        });
      }
    }

    if (selected.length === 0) {
      return { events: [], fromSeq: this.lastSeq, toSeq: this.lastSeq, truncated };
    }

    return {
      events: selected,
      fromSeq: truncated ? this.evictedThroughSeq : from,
      toSeq: selected[selected.length - 1]!.seq,
      truncated,
    };
  }

  /** Most recent events of a given kind — used to re-surface open approvals. */
  findByKind<K extends AgentEvent['kind']>(kind: K): Extract<AgentEvent, { kind: K }>[] {
    const out: Extract<AgentEvent, { kind: K }>[] = [];
    for (const item of this.entries) {
      if (item.streaming) {
        if (item.kind === kind) {
          out.push(materializeStreamingEvent(item, item.text) as Extract<AgentEvent, { kind: K }>);
        }
      } else if (item.event.kind === kind) {
        out.push(item.event as Extract<AgentEvent, { kind: K }>);
      }
    }
    return out;
  }

  clear(): void {
    this.entries = [];
    this.totalBytes = 0;
  }
}
