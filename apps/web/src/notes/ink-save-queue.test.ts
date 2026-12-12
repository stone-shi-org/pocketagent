import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CreateNoteAnnotationRequest,
  NoteAnnotation,
  NoteAnnotationInkData,
  NoteAnnotationInkStroke,
  NoteAnnotationMutationResponse,
  UpdateNoteAnnotationRequest,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import {
  INK_KEEPALIVE_MAX_BYTES,
  INK_SAVE_DEBOUNCE_MS,
  InkSaveQueue,
  type InkSaveQueueApi,
} from './ink-save-queue.js';
import { formatInkLimitsNotice } from './useNoteAnnotations.js';
import { enforceInkLimitsWithReport } from './ink-engine.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStroke(id: string, x = 0.2): NoteAnnotationInkStroke {
  return {
    id,
    tool: 'pen',
    color: '#2563eb',
    width: 3.5,
    opacity: 1,
    points: [
      [x, 0.2, 0.5],
      [x + 0.1, 0.4, 0.8],
    ],
  };
}

function makeInkData(
  strokes: NoteAnnotationInkStroke[],
  mode: NoteAnnotationInkData['mode'] = 'diagram_overlay',
): NoteAnnotationInkData {
  return {
    version: 1,
    mode,
    refWidth: 800,
    refHeight: 400,
    strokes,
  };
}

function makeInkAnnotation(
  id: string,
  strokes: NoteAnnotationInkStroke[],
  over: Partial<NoteAnnotation> = {},
): NoteAnnotation {
  return {
    id,
    kind: 'ink',
    anchorType: 'image',
    color: 'blue',
    calloutStyle: null,
    displayMode: 'popover',
    matchAll: false,
    title: null,
    body: '',
    quote: { exact: 'diagram', prefix: '', suffix: '' },
    startOffset: 0,
    endOffset: 0,
    headingAnchor: 'arch',
    targetRef: 'Assets/arch.png#0',
    source: 'user',
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    inkData: makeInkData(strokes),
    ...over,
  };
}

const ULID_1 = '01J00000000000000000000101';
const ULID_2 = '01J00000000000000000000102';
const ULID_TEMP = '01J00000000000000000000999';

afterEach(() => {
  vi.useRealTimers();
});

describe('PA-285 Round 1 fixes: InkSaveQueue (SSE self-echo, flush, serialization)', () => {
  it('Finding 1: skips SSE self-echoes, defers mid-draw SSE until drain, and preserves unsaved strokes across list merges', async () => {
    vi.useFakeTimers();

    const sA = makeStroke('st_A', 0.1);
    const sB = makeStroke('st_B', 0.3);
    const sC = makeStroke('st_C', 0.5);

    const patchCalls: Array<{
      annId: string;
      body: UpdateNoteAnnotationRequest;
      defer: Deferred<NoteAnnotationMutationResponse>;
    }> = [];
    const deferredExternalRefresh = vi.fn();

    const api: InkSaveQueueApi = {
      listNoteAnnotations: vi.fn(async () => ({
        path: 'Note.md',
        annotations: [makeInkAnnotation(ULID_1, [sA])],
        version: 'vA',
        state: 'ok' as const,
      })),
      createNoteAnnotation: vi.fn(),
      updateNoteAnnotation: vi.fn((_vaultId, annId, body) => {
        const d = deferred<NoteAnnotationMutationResponse>();
        patchCalls.push({ annId, body, defer: d });
        return d.promise;
      }),
      deleteNoteAnnotation: vi.fn(),
    };

    const queue = new InkSaveQueue(api, {
      onDeferredExternalRefresh: deferredExternalRefresh,
    });
    queue.setKnownVersion('v1', 'Note.md', 'v0');

    // Stroke A queued & dispatched after debounce
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([sA]) });
    vi.advanceTimersByTime(INK_SAVE_DEBOUNCE_MS);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]!.body.inkData?.strokes.map((s) => s.id)).toEqual(['st_A']);

    // While Stroke A's PATCH is in flight, Stroke B is drawn locally (queued).
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([sA, sB]) });

    // SSE annotations_changed for A's write (`vA`) arrives BEFORE A's HTTP response lands -> deferred!
    expect(queue.shouldSkipSseRefresh('v1', 'Note.md', 'vA')).toBe(false);
    expect(queue.deferSseRefreshIfBusy('v1', 'Note.md', 'vA')).toBe(true);

    // Even if an explicit refetch returns only [A], mergeServerAnnotations preserves [A, B]!
    const mergedDuringDraw = queue.mergeServerAnnotations('v1', 'Note.md', [
      makeInkAnnotation(ULID_1, [sA]),
    ]);
    expect(mergedDuringDraw[0]!.inkData?.strokes.map((s) => s.id)).toEqual(['st_A', 'st_B']);

    // Stroke C is built on top of preserved [A, B] -> [A, B, C]
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([sA, sB, sC]) });

    // Resolve Stroke A's PATCH with version `vA`
    patchCalls[0]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_1, [sA]),
      version: 'vA',
    });
    await Promise.resolve();
    await Promise.resolve();

    // SSE self-echo for `vA` is now recognized and skipped immediately
    expect(queue.shouldSkipSseRefresh('v1', 'Note.md', 'vA')).toBe(true);
    // Still busy with debounced [A, B, C]
    expect(deferredExternalRefresh).not.toHaveBeenCalled();

    // Advance debounce -> sends ONE PATCH with [A, B, C] using `vA`
    vi.advanceTimersByTime(INK_SAVE_DEBOUNCE_MS);
    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]!.body.baseVersion).toBe('vA');
    expect(patchCalls[1]!.body.inkData?.strokes.map((s) => s.id)).toEqual(['st_A', 'st_B', 'st_C']);

    patchCalls[1]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_1, [sA, sB, sC]),
      version: 'vABC',
    });
    await queue.waitForIdle();

    // Deferred SSE had `vA` which is a known local write -> NO redundant refetch fired!
    expect(deferredExternalRefresh).not.toHaveBeenCalled();
    // Delayed echo of `vA` or `vABC` is still skipped; an unknown external version is NOT skipped
    expect(queue.shouldSkipSseRefresh('v1', 'Note.md', 'vA')).toBe(true);
    expect(queue.shouldSkipSseRefresh('v1', 'Note.md', 'vABC')).toBe(true);
    expect(queue.shouldSkipSseRefresh('v1', 'Note.md', 'vExternal')).toBe(false);
    expect(queue.shouldSkipSseRefresh('v1', 'Note.md', null)).toBe(false);

    // If a genuine external SSE arrives while drawing, it defers and fires ONCE after drain!
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { title: 'Updated' });
    expect(queue.deferSseRefreshIfBusy('v1', 'Note.md', 'vExternal')).toBe(true);
    vi.advanceTimersByTime(INK_SAVE_DEBOUNCE_MS);
    expect(patchCalls).toHaveLength(3);
    patchCalls[2]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_1, [sA, sB, sC], { title: 'Updated' }),
      version: 'vTitle',
    });
    await queue.waitForIdle();
    expect(deferredExternalRefresh).toHaveBeenCalledTimes(1);
    expect(deferredExternalRefresh).toHaveBeenCalledWith('v1', 'Note.md');
  });

  it('Finding 2: flushes pending debounced saves on note switch/unmount with captured path & version, and drains strokes queued during in-flight POST', async () => {
    vi.useFakeTimers();

    const s1 = makeStroke('st_1', 0.1);
    const s2 = makeStroke('st_2', 0.4);
    const s3 = makeStroke('st_3', 0.7);

    const createCalls: Array<{
      body: CreateNoteAnnotationRequest;
      opts?: { keepalive?: boolean };
      defer: Deferred<NoteAnnotationMutationResponse>;
    }> = [];
    const patchCalls: Array<{
      annId: string;
      body: UpdateNoteAnnotationRequest;
      opts?: { keepalive?: boolean };
      defer: Deferred<NoteAnnotationMutationResponse>;
    }> = [];

    const api: InkSaveQueueApi = {
      listNoteAnnotations: vi.fn(),
      createNoteAnnotation: vi.fn((_vaultId, body, opts) => {
        const d = deferred<NoteAnnotationMutationResponse>();
        createCalls.push({ body, opts, defer: d });
        return d.promise;
      }),
      updateNoteAnnotation: vi.fn((_vaultId, annId, body, opts) => {
        const d = deferred<NoteAnnotationMutationResponse>();
        patchCalls.push({ annId, body, opts, defer: d });
        return d.promise;
      }),
      deleteNoteAnnotation: vi.fn(),
    };

    const queue = new InkSaveQueue(api);
    queue.setKnownVersion('v1', 'NoteA.md', 'vA0');
    queue.setKnownVersion('v1', 'NoteB.md', 'vB0');

    // 1. Pending debounced save on NoteA -> user switches to NoteB after 50ms (before 420ms debounce)
    queue.enqueuePatch('v1', 'NoteA.md', ULID_1, { inkData: makeInkData([s1]) });
    vi.advanceTimersByTime(50);
    expect(patchCalls).toHaveLength(0);

    // Note switch calls flushScope for departing NoteA -> fires immediately with NoteA's path & version!
    queue.flushScope('v1', 'NoteA.md');
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]!.annId).toBe(ULID_1);
    expect(patchCalls[0]!.body.path).toBe('NoteA.md');
    expect(patchCalls[0]!.body.baseVersion).toBe('vA0');
    expect(patchCalls[0]!.body.inkData?.strokes.map((s) => s.id)).toEqual(['st_1']);

    patchCalls[0]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_1, [s1]),
      version: 'vA1',
    });
    await queue.waitForIdle();

    // 2. New ink annotation POST in flight on NoteA; user draws s2 & s3 during POST, then switches away / unmounts
    const optimistic = makeInkAnnotation(ULID_TEMP, [s1]);
    queue.enqueueCreate({
      vaultId: 'v1',
      notePath: 'NoteA.md',
      createKey: 'diagram:Assets/arch.png#0',
      tempId: ULID_TEMP,
      optimisticAnnotation: optimistic,
      requestBody: {
        path: 'NoteA.md',
        kind: 'ink',
        anchorType: 'image',
        color: 'blue',
        displayMode: 'popover',
        quote: { exact: 'arch', prefix: '', suffix: '' },
        startOffset: 0,
        endOffset: 0,
        headingAnchor: 'arch',
        targetRef: 'Assets/arch.png#0',
        inkData: makeInkData([s1]),
      },
    });
    expect(createCalls).toHaveLength(1);

    // Queue follow-up strokes while POST is still in flight (by tempId AND by createKey)
    queue.enqueuePatch('v1', 'NoteA.md', ULID_TEMP, { inkData: makeInkData([s1, s2]) });
    queue.enqueuePatch(
      'v1',
      'NoteA.md',
      ULID_TEMP,
      { inkData: makeInkData([s1, s2, s3]), title: 'Sketch title' },
      'diagram:Assets/arch.png#0',
    );

    // mergeServerAnnotations keeps the optimistic tempId with latest [s1, s2, s3] + title!
    const mergedWithTemp = queue.mergeServerAnnotations('v1', 'NoteA.md', []);
    expect(mergedWithTemp).toHaveLength(1);
    expect(mergedWithTemp[0]!.id).toBe(ULID_TEMP);
    expect(mergedWithTemp[0]!.inkData?.strokes.map((s) => s.id)).toEqual(['st_1', 'st_2', 'st_3']);
    expect(mergedWithTemp[0]!.title).toBe('Sketch title');

    // User switches away / unmounts while POST is still in flight!
    queue.flushAll();

    // Initial POST resolves with real server id ULID_2 -> queued strokes MUST immediately PATCH ULID_2 on NoteA!
    createCalls[0]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_2, [s1]),
      version: 'vA2',
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]!.annId).toBe(ULID_2);
    expect(patchCalls[1]!.body.path).toBe('NoteA.md');
    expect(patchCalls[1]!.body.baseVersion).toBe('vA2');
    expect(patchCalls[1]!.body.title).toBe('Sketch title');
    expect(patchCalls[1]!.body.inkData?.strokes.map((s) => s.id)).toEqual(['st_1', 'st_2', 'st_3']);

    patchCalls[1]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_2, [s1, s2, s3], { title: 'Sketch title' }),
      version: 'vA3',
    });
    await queue.waitForIdle();

    // 3. pagehide keepalive flush passes keepalive: true for small payloads and omits it over 60 KiB
    queue.enqueuePatch('v1', 'NoteB.md', ULID_1, { inkData: makeInkData([s1]) });
    queue.flushAll({ keepalive: true });
    expect(patchCalls).toHaveLength(3);
    expect(patchCalls[2]!.opts).toEqual({ keepalive: true });
    patchCalls[2]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_1, [s1]),
      version: 'vB1',
    });
    await queue.waitForIdle();

    const oversizedForKeepalive = Array.from({ length: 200 }, (_, idx) => ({
      id: `big_${idx}`,
      tool: 'pen' as const,
      color: '#2563eb',
      width: 3,
      opacity: 1,
      points: Array.from(
        { length: 20 },
        (_, j) => [Number((j / 20).toFixed(4)), Number(((idx % 10) / 10).toFixed(4)), 0.5] as [number, number, number],
      ),
    }));
    const bigInk = makeInkData(oversizedForKeepalive);
    expect(new TextEncoder().encode(JSON.stringify(bigInk)).byteLength).toBeGreaterThan(
      INK_KEEPALIVE_MAX_BYTES,
    );
    queue.enqueuePatch('v1', 'NoteB.md', ULID_1, { inkData: bigInk });
    queue.flushAll({ keepalive: true });
    expect(patchCalls).toHaveLength(4);
    expect(patchCalls[3]!.opts).toBeUndefined();
    patchCalls[3]!.defer.resolve({
      annotation: makeInkAnnotation(ULID_1, oversizedForKeepalive),
      version: 'vB2',
    });
    await queue.waitForIdle();
  });

  it('Finding 3: serializes saves per annotation (and per note) so at most one save is in flight and 409 retries always send the latest strokes', async () => {
    vi.useFakeTimers();

    const s1 = makeStroke('st_1', 0.1);
    const s2 = makeStroke('st_2', 0.3);
    const s3 = makeStroke('st_3', 0.6);

    let inFlightCount = 0;
    let maxInFlight = 0;
    const sentPayloads: Array<{ annId: string; baseVersion: string; strokeIds: string[] }> = [];
    const patchDefers: Array<Deferred<NoteAnnotationMutationResponse>> = [];

    const api: InkSaveQueueApi = {
      listNoteAnnotations: vi.fn(async () => ({
        path: 'Note.md',
        annotations: [makeInkAnnotation(ULID_1, []), makeInkAnnotation(ULID_2, [])],
        version: 'vConcurrentExternal',
        state: 'ok' as const,
      })),
      createNoteAnnotation: vi.fn(),
      updateNoteAnnotation: vi.fn(
        (_vaultId: string, annId: string, body: UpdateNoteAnnotationRequest) => {
          inFlightCount += 1;
          maxInFlight = Math.max(maxInFlight, inFlightCount);
          sentPayloads.push({
            annId,
            baseVersion: body.baseVersion,
            strokeIds: body.inkData?.strokes.map((s) => s.id) ?? [],
          });
          const d = deferred<NoteAnnotationMutationResponse>();
          patchDefers.push(d);
          return d.promise.finally(() => {
            inFlightCount -= 1;
          });
        },
      ),
      deleteNoteAnnotation: vi.fn(),
    };

    const queue = new InkSaveQueue(api);
    queue.setKnownVersion('v1', 'Note.md', 'v0');

    // Send S1 after debounce
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([s1]) });
    vi.advanceTimersByTime(INK_SAVE_DEBOUNCE_MS);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.strokeIds).toEqual(['st_1']);

    // While S1 is in flight, user draws S2 and S3 and even waits past multiple debounce windows!
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([s1, s2]) });
    vi.advanceTimersByTime(INK_SAVE_DEBOUNCE_MS * 3);
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([s1, s2, s3]) });
    vi.advanceTimersByTime(INK_SAVE_DEBOUNCE_MS * 3);

    // Strictly ONE PATCH in flight — never two concurrent PATCHes for the same annotation!
    expect(sentPayloads).toHaveLength(1);
    expect(maxInFlight).toBe(1);

    // Now simulate S1 hitting a 409 version_conflict (e.g. concurrent highlight on same note):
    // The 409 retry MUST absorb queued [s1, s2, s3] instead of retrying stale [s1]!
    patchDefers[0]!.reject(new ApiError('conflict', 409, 'version_conflict'));
    await vi.advanceTimersByTimeAsync(0);

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]!.baseVersion).toBe('vConcurrentExternal');
    expect(sentPayloads[1]!.strokeIds).toEqual(['st_1', 'st_2', 'st_3']);
    expect(maxInFlight).toBe(1);

    patchDefers[1]!.resolve({
      annotation: makeInkAnnotation(ULID_1, [s1, s2, s3]),
      version: 'v123',
    });
    await queue.waitForIdle();

    // Flushing two DIFFERENT ink annotations on the same note also runs sequentially with fresh versions (zero self-409s)!
    queue.enqueuePatch('v1', 'Note.md', ULID_1, { inkData: makeInkData([s1]) });
    queue.enqueuePatch('v1', 'Note.md', ULID_2, { inkData: makeInkData([s2]) });
    queue.flushScope('v1', 'Note.md');

    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[2]!.annId).toBe(ULID_1);
    expect(sentPayloads[2]!.baseVersion).toBe('v123');
    expect(maxInFlight).toBe(1);

    patchDefers[2]!.resolve({
      annotation: makeInkAnnotation(ULID_1, [s1]),
      version: 'vNext1',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(sentPayloads).toHaveLength(4);
    expect(sentPayloads[3]!.annId).toBe(ULID_2);
    expect(sentPayloads[3]!.baseVersion).toBe('vNext1');
    expect(maxInFlight).toBe(1);

    patchDefers[3]!.resolve({
      annotation: makeInkAnnotation(ULID_2, [s2]),
      version: 'vNext2',
    });
    await queue.waitForIdle();
  });

  it('cancels an in-flight temp creation cleanly by deleting the created server record without sending queued patches', async () => {
    const s1 = makeStroke('st_1', 0.1);
    const s2 = makeStroke('st_2', 0.5);
    const createDefer = deferred<NoteAnnotationMutationResponse>();
    const deleteSpy = vi.fn(async () => ({ version: 'vDel' }));
    const patchSpy = vi.fn();

    const queue = new InkSaveQueue({
      listNoteAnnotations: vi.fn(),
      createNoteAnnotation: vi.fn(() => createDefer.promise),
      updateNoteAnnotation: patchSpy,
      deleteNoteAnnotation: deleteSpy,
    });
    queue.setKnownVersion('v1', 'Note.md', 'v0');

    queue.enqueueCreate({
      vaultId: 'v1',
      notePath: 'Note.md',
      createKey: 'sketch:1',
      tempId: ULID_TEMP,
      optimisticAnnotation: makeInkAnnotation(ULID_TEMP, [s1]),
      requestBody: {
        path: 'Note.md',
        kind: 'ink',
        anchorType: 'block',
        color: 'blue',
        displayMode: 'inline',
        quote: { exact: 'Sketch', prefix: '', suffix: '' },
        startOffset: 0,
        endOffset: 0,
        headingAnchor: 'arch',
        targetRef: 'arch:p:12345678',
        inkData: makeInkData([s1], 'sketch_card'),
      },
    });
    queue.enqueuePatch('v1', 'Note.md', ULID_TEMP, { inkData: makeInkData([s1, s2], 'sketch_card') });

    const { wasTemp, waitForInFlight } = queue.cancelAnnotation('v1', 'Note.md', ULID_TEMP);
    expect(wasTemp).toBe(true);

    createDefer.resolve({
      annotation: makeInkAnnotation(ULID_2, [s1]),
      version: 'vCreated',
    });
    await waitForInFlight;

    expect(patchSpy).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledWith('v1', ULID_2, 'Note.md', 'vCreated');
  });

  it('surfaces a user-facing notice when enforceInkLimitsWithReport trims oldest strokes past 500 strokes or 100 KB', () => {
    const okReport = enforceInkLimitsWithReport(makeInkData([makeStroke('s0')]));
    expect(okReport.droppedStrokeCount).toBe(0);
    expect(okReport.dropReason).toBeNull();
    expect(formatInkLimitsNotice(okReport)).toBeNull();

    const tooMany = Array.from({ length: 505 }, (_, i) => makeStroke(`s_${i}`, 0.1));
    const countReport = enforceInkLimitsWithReport(makeInkData(tooMany));
    expect(countReport.droppedStrokeCount).toBe(5);
    expect(countReport.dropReason).toBe('stroke_limit');
    expect(formatInkLimitsNotice(countReport)).toContain('500-stroke limit');
    expect(formatInkLimitsNotice(countReport)).toContain('5 oldest strokes');

    // Heavy zigzag strokes that exceed 100 KB even after max RDP simplification
    const zigzagPoints: Array<[number, number, number]> = Array.from({ length: 300 }, (_, i) => [
      Number(((i / 300) * 0.9 + 0.05).toFixed(4)),
      i % 2 === 0 ? 0.1 : 0.9,
      0.5,
    ]);
    const heavyStrokes: NoteAnnotationInkStroke[] = Array.from({ length: 40 }, (_, i) => ({
      id: `heavy_${i}`,
      tool: 'pen',
      color: '#2563eb',
      width: 3,
      opacity: 1,
      points: zigzagPoints,
    }));
    const sizeReport = enforceInkLimitsWithReport(makeInkData(heavyStrokes));
    expect(sizeReport.droppedStrokeCount).toBeGreaterThan(0);
    expect(sizeReport.dropReason).toBe('size_limit');
    expect(formatInkLimitsNotice(sizeReport)).toContain('100 KB size limit');
  });
});
