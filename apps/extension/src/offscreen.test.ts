import { describe, expect, it } from 'vitest';
import type { ExtensionMessage } from './messages.js';
import {
  OffscreenAudioController,
  registerOffscreenDocument,
  type OffscreenAudioContextLike,
  type OffscreenCaptureEnv,
  type OffscreenMediaStreamLike,
  type OffscreenMediaTrackLike,
  type OffscreenSourceNodeLike,
  type OffscreenWorkletNodeLike,
} from './offscreen.js';

interface FakeTrack extends OffscreenMediaTrackLike {
  readonly label: string;
  stopped: boolean;
  emitEnded(): void;
}

interface FakeStream extends OffscreenMediaStreamLike {
  readonly tracks: FakeTrack[];
}

interface FakeSourceNode extends OffscreenSourceNodeLike {
  connectedTo: unknown[];
  disconnected: boolean;
}

interface FakeWorkletNode extends OffscreenWorkletNodeLike {
  disconnected: boolean;
  portClosed: boolean;
  emitFrame(samples: Float32Array): void;
}

interface FakeAudioContext extends OffscreenAudioContextLike {
  closed: boolean;
  addModuleCalls: string[];
  createdSources: FakeSourceNode[];
}

function makeFakeTrack(label: string): FakeTrack {
  const endedListeners: Array<() => void> = [];
  return {
    label,
    stopped: false,
    stop() {
      this.stopped = true;
    },
    addEventListener(type, listener) {
      if (type === 'ended') endedListeners.push(listener);
    },
    emitEnded() {
      for (const fn of [...endedListeners]) fn();
    },
  };
}

function makeFakeStream(label: string, trackCount = 1): FakeStream {
  const tracks = Array.from({ length: trackCount }, (_, i) => makeFakeTrack(`${label}-track-${i}`));
  return {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  };
}

function makeFakeWorklet(): FakeWorkletNode {
  const node: FakeWorkletNode = {
    disconnected: false,
    portClosed: false,
    port: {
      onmessage: null,
      close() {
        node.portClosed = true;
      },
    },
    disconnect() {
      node.disconnected = true;
    },
    emitFrame(samples: Float32Array) {
      node.port.onmessage?.({ data: samples } as MessageEvent<Float32Array>);
    },
  };
  return node;
}

function makeFakeAudioContext(opts: {
  sampleRate?: number;
  addModuleError?: Error;
  createSourceError?: Error;
} = {}): FakeAudioContext {
  const destination = { kind: 'destination' };
  const createdSources: FakeSourceNode[] = [];
  const ctx: FakeAudioContext = {
    state: 'running',
    sampleRate: opts.sampleRate ?? 16_000,
    destination,
    closed: false,
    addModuleCalls: [],
    createdSources,
    audioWorklet: {
      async addModule(moduleURL: string) {
        ctx.addModuleCalls.push(moduleURL);
        if (opts.addModuleError) throw opts.addModuleError;
      },
    },
    async resume() {},
    async close() {
      ctx.closed = true;
    },
    createMediaStreamSource() {
      if (opts.createSourceError) throw opts.createSourceError;
      const src: FakeSourceNode = {
        connectedTo: [],
        disconnected: false,
        connect(dest: unknown) {
          src.connectedTo.push(dest);
          return dest;
        },
        disconnect() {
          src.disconnected = true;
        },
      };
      createdSources.push(src);
      return src;
    },
  };
  return ctx;
}

describe('OffscreenAudioController stream cleanup & capture lifecycle (PA-216)', () => {
  it('stops all tabStream tracks when AudioContext constructor throws', async () => {
    const tabStream = makeFakeStream('tab-7', 2);
    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => tabStream,
      createAudioContext: () => {
        throw new Error('AudioContext hardware limit exceeded');
      },
      createWorkletNode: () => makeFakeWorklet(),
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async () => ({ ok: true }),
    };
    const ctrl = new OffscreenAudioController(env);

    const res = await ctrl.startTabCapture('stream-7', 7, false);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('AudioContext hardware limit exceeded');
    expect(tabStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
  });

  it('stops all tabStream tracks and closes AudioContext when audioWorklet.addModule throws', async () => {
    const tabStream = makeFakeStream('tab-7', 2);
    const ctx = makeFakeAudioContext({
      addModuleError: new Error('Failed to load pcm-worklet-processor.js'),
    });
    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => tabStream,
      createAudioContext: () => ctx,
      createWorkletNode: () => makeFakeWorklet(),
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async () => ({ ok: true }),
    };
    const ctrl = new OffscreenAudioController(env);

    const res = await ctrl.startTabCapture('stream-7', 7, false);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Failed to load pcm-worklet-processor.js');
    expect(tabStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(ctx.closed).toBe(true);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
  });

  it('stops tabStream tracks, disconnects partial sourceNode, and cleans up empty session when AudioWorkletNode throws', async () => {
    const tabStream = makeFakeStream('tab-7');
    const ctx = makeFakeAudioContext();
    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => tabStream,
      createAudioContext: () => ctx,
      createWorkletNode: () => {
        throw new Error('AudioWorkletNode not registered');
      },
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async () => ({ ok: true }),
    };
    const ctrl = new OffscreenAudioController(env);

    const res = await ctrl.startTabCapture('stream-7', 7, false);
    expect(res.ok).toBe(false);
    expect(tabStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(ctx.createdSources[0]?.disconnected).toBe(true);
    expect(ctx.closed).toBe(true);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
  });

  it('preserves sibling tab capture when a second tab fails to wire, while stopping the failed tab stream', async () => {
    const tab7Stream = makeFakeStream('tab-7');
    const tab8Stream = makeFakeStream('tab-8');
    const ctx = makeFakeAudioContext();
    let streamIdx = 0;
    let workletCalls = 0;
    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => (streamIdx++ === 0 ? tab7Stream : tab8Stream),
      createAudioContext: () => ctx,
      createWorkletNode: () => {
        workletCalls++;
        if (workletCalls === 2) throw new Error('Worklet failure on tab 8');
        return makeFakeWorklet();
      },
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async () => ({ ok: true }),
    };
    const ctrl = new OffscreenAudioController(env);

    expect((await ctrl.startTabCapture('stream-7', 7, false)).ok).toBe(true);
    const secondRes = await ctrl.startTabCapture('stream-8', 8, false);
    expect(secondRes.ok).toBe(false);

    expect(tab8Stream.tracks.every((t) => t.stopped)).toBe(true);
    expect(tab7Stream.tracks.every((t) => !t.stopped)).toBe(true);
    expect(ctx.closed).toBe(false);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [7], micEnabled: false, hasContext: true });
  });

  it('stops micStream tracks and cleans up empty session when mic wiring or mic getUserMedia fails', async () => {
    // 1. Mic wiring fails after getUserMedia succeeded
    {
      const micStream = makeFakeStream('mic');
      const ctx = makeFakeAudioContext();
      const env: OffscreenCaptureEnv = {
        getUserMedia: async () => micStream,
        createAudioContext: () => ctx,
        createWorkletNode: () => {
          throw new Error('Worklet failed for mic');
        },
        getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
        sendMessage: async () => ({ ok: true }),
      };
      const ctrl = new OffscreenAudioController(env);

      const res = await ctrl.setMicEnabled(true);
      expect(res.ok).toBe(false);
      expect(res.micEnabled).toBe(false);
      expect(micStream.tracks.every((t) => t.stopped)).toBe(true);
      expect(ctx.closed).toBe(true);
      expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
    }

    // 2. Mic getUserMedia throws when no tab channels exist -> empty AudioContext is closed
    {
      const ctx = makeFakeAudioContext();
      const env: OffscreenCaptureEnv = {
        getUserMedia: async () => {
          throw new Error('NotAllowedError');
        },
        createAudioContext: () => ctx,
        createWorkletNode: () => makeFakeWorklet(),
        getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
        sendMessage: async () => ({ ok: true }),
      };
      const ctrl = new OffscreenAudioController(env);

      const res = await ctrl.setMicEnabled(true);
      expect(res.ok).toBe(false);
      expect(ctx.closed).toBe(true);
      expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
    }
  });

  it('routes tab audio to destination (unmuted), never routes mic to destination, and tears down all tracks on stop', async () => {
    const tabStream = makeFakeStream('tab-7');
    const micStream = makeFakeStream('mic');
    const ctx = makeFakeAudioContext();
    const sentMessages: ExtensionMessage[] = [];
    let call = 0;

    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => (call++ === 0 ? tabStream : micStream),
      createAudioContext: () => ctx,
      createWorkletNode: () => makeFakeWorklet(),
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async (m: ExtensionMessage) => {
        sentMessages.push(m);
        return { ok: true };
      },
    };
    const ctrl = new OffscreenAudioController(env);

    const started = await ctrl.startTabCapture('stream-7', 7, true);
    expect(started).toEqual({ ok: true, micEnabled: true });
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [7], micEnabled: true, hasContext: true });

    // Tab audio MUST be routed to destination; mic MUST NOT be routed to destination.
    expect(ctx.createdSources[0]?.connectedTo).toContain(ctx.destination);
    expect(ctx.createdSources[1]?.connectedTo).not.toContain(ctx.destination);

    // Stopping single tab keeps mic alive
    await ctrl.stopSingleTabCapture(7);
    expect(tabStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(micStream.tracks.every((t) => !t.stopped)).toBe(true);
    expect(ctx.closed).toBe(false);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: true, hasContext: true });

    // Stopping all capture stops mic tracks and closes AudioContext
    await ctrl.stopAllCapture();
    expect(micStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(ctx.closed).toBe(true);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
    expect(sentMessages).toEqual([]);
  });

  it('stops all capture immediately if the service worker answers an utterance with stopCapture: true', async () => {
    const tabStream = makeFakeStream('tab-7');
    const ctx = makeFakeAudioContext({ sampleRate: 16_000 });
    const worklet = makeFakeWorklet();
    let perfMs = 0;
    const sentMessages: ExtensionMessage[] = [];

    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => tabStream,
      createAudioContext: () => ctx,
      createWorkletNode: () => worklet,
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async (m: ExtensionMessage) => {
        sentMessages.push(m);
        return { ok: false, stopCapture: true };
      },
      perfNow: () => perfMs,
      now: () => 10_000 + perfMs,
    };
    const ctrl = new OffscreenAudioController(env);
    await ctrl.startTabCapture('stream-7', 7, false, 500);

    // Drive speech (500ms loud frames) + hangover (600ms silent frames) to emit an utterance
    const loud = new Float32Array(160).fill(0.25); // 10ms at 16kHz
    const silent = new Float32Array(160).fill(0);
    for (let i = 0; i < 50; i++) {
      perfMs += 10;
      worklet.emitFrame(loud);
    }
    for (let i = 0; i < 70; i++) {
      perfMs += 10;
      worklet.emitFrame(silent);
    }

    // Wait for the async sendMessage().then(...) teardown
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(sentMessages.some((m) => m.type === 'OFFSCREEN_AUDIO_UTTERANCE')).toBe(true);
    expect(tabStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(ctx.closed).toBe(true);
    expect(ctrl.getState()).toEqual({ ok: true, activeTabIds: [], micEnabled: false, hasContext: false });
  });

  it('wires OFFSCREEN_GET_STATE and OFFSCREEN_STOP_AUDIO through registerOffscreenDocument', async () => {
    const tabStream = makeFakeStream('tab-12');
    const ctx = makeFakeAudioContext();
    const listeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => boolean | void
    > = [];
    const fakeChrome = {
      runtime: {
        getURL: (p: string) => `chrome-extension://ext/${p}`,
        sendMessage: async () => ({ ok: true }),
        onMessage: {
          addListener: (cb: (typeof listeners)[number]) => listeners.push(cb),
          removeListener: () => {},
        },
      },
    } as unknown as typeof chrome;

    const env: OffscreenCaptureEnv = {
      getUserMedia: async () => tabStream,
      createAudioContext: () => ctx,
      createWorkletNode: () => makeFakeWorklet(),
      getRuntimeUrl: (p) => `chrome-extension://ext/${p}`,
      sendMessage: async () => ({ ok: true }),
    };
    registerOffscreenDocument(fakeChrome, env);

    const dispatch = <T,>(msg: ExtensionMessage) =>
      new Promise<T>((resolve) => {
        for (const l of listeners) l(msg, {}, (res) => resolve(res as T));
      });

    const startRes = await dispatch<{ ok: boolean }>({
      type: 'OFFSCREEN_START_AUDIO',
      streamId: 's-12',
      tabId: 12,
      includeMic: false,
    });
    expect(startRes.ok).toBe(true);

    const state = await dispatch<{ ok: boolean; activeTabIds: number[]; micEnabled: boolean }>({
      type: 'OFFSCREEN_GET_STATE',
    });
    expect(state).toMatchObject({ ok: true, activeTabIds: [12], micEnabled: false });

    await dispatch({ type: 'OFFSCREEN_STOP_AUDIO' });
    expect(tabStream.tracks.every((t) => t.stopped)).toBe(true);
    expect(ctx.closed).toBe(true);
  });
});
