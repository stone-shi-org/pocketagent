import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NOTE_DICTATION_VAD_OPTIONS,
  SpeechEndpointer,
  VoiceStreamCloseCode,
  type PlannerModel,
  type VoiceTranscribeResponse,
} from '@pocketagent/protocol';
import { DEFAULT_HOST, hostEndpoint } from '../api/host.js';
import { resetSharedAudioContext } from './audio-context.js';
import type { LiveListenOptions } from './live-listen.js';
import {
  NOTE_DICTATION_FRAME_SAMPLES,
  NoteDictationController,
  buildDictationPromptHint,
  buildVoiceStreamUrl,
  resolveNoteDictationConfig,
  type LiveListenControllerLike,
} from './note-dictation.js';
import { judgeDictationUtterance } from './utterance-harness.js';

class MockGainNode {
  readonly gain = {
    value: 1,
    setValueAtTime: vi.fn(),
  };
  connectedTo: unknown[] = [];
  disconnect = vi.fn();

  connect(dest: unknown): void {
    this.connectedTo.push(dest);
  }
}

class MockAudioWorkletNode {
  connectedTo: unknown[] = [];
  port = {
    onmessage: null as ((event: MessageEvent<Float32Array>) => void) | null,
    close: vi.fn(),
  };
  disconnect = vi.fn();

  constructor(_ctx: unknown, _name: string) {}

  connect(dest: unknown): void {
    this.connectedTo.push(dest);
  }

  emitFrame(frame: Float32Array): void {
    this.port.onmessage?.({ data: frame } as MessageEvent<Float32Array>);
  }
}

class MockAudioContext {
  state: 'suspended' | 'running' | 'closed' = 'running';
  sampleRate = 48_000;
  currentTime = 0;
  readonly destination = { name: 'hardware-destination' };
  gainNodes: MockGainNode[] = [];
  workletNodes: MockAudioWorkletNode[] = [];

  audioWorklet = {
    addModule: vi.fn(async () => {}),
  };

  createMediaStreamSource(): { connect: (dest: unknown) => void; disconnect: () => void } {
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }

  createGain(): MockGainNode {
    const gain = new MockGainNode();
    this.gainNodes.push(gain);
    return gain;
  }

  async resume(): Promise<void> {
    this.state = 'running';
  }

  async close(): Promise<void> {
    this.state = 'closed';
  }
}

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  readonly sentBinary: ArrayBuffer[] = [];
  readonly sentText: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(readonly url: string) {}

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  send(data: string | ArrayBuffer): void {
    if (typeof data === 'string') {
      this.sentText.push(data);
    } else {
      this.sentBinary.push(data);
    }
  }

  emitJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  close(code = 1000, reason = ''): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

function makePlannerModel(overrides: Partial<PlannerModel> = {}): PlannerModel {
  return {
    id: 'm-1',
    providerId: 'p-1',
    modelId: 'realtime_eou_120m-v1',
    label: 'Parakeet Realtime 120M',
    capabilities: ['stt'],
    supportsEffort: false,
    contextWindow: null,
    sortOrder: 0,
    createdAt: 1,
    sttStreamingMode: 'live_stt_grpc',
    sttHasEou: true,
    sttHasPunctuation: false,
    sttMultilingual: false,
    ...overrides,
  };
}

describe('PA-318: note-dictation client controller & helpers', () => {
  let mockContext: MockAudioContext | null = null;
  let mockTrack: { stop: ReturnType<typeof vi.fn>; onended: (() => void) | null };

  beforeEach(() => {
    resetSharedAudioContext();
    mockContext = null;
    mockTrack = { stop: vi.fn(), onended: null };
    const mockStream = {
      getTracks: () => [mockTrack],
    };

    vi.stubGlobal('AudioContext', function () {
      mockContext = new MockAudioContext();
      return mockContext;
    });
    vi.stubGlobal('AudioWorkletNode', function (ctx: unknown, name: string) {
      const node = new MockAudioWorkletNode(ctx, name);
      mockContext?.workletNodes.push(node);
      return node;
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => mockStream),
      },
    });
  });

  afterEach(() => {
    resetSharedAudioContext();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('buildVoiceStreamUrl & resolveNoteDictationConfig', () => {
    it('builds standalone and Hub-prefixed /api/voice/stream URLs preserving empty language override', () => {
      expect(buildVoiceStreamUrl(DEFAULT_HOST)).toBe('/api/voice/stream?target=note');
      expect(
        buildVoiceStreamUrl(hostEndpoint('box-1', '/h/box-1'), {
          target: 'note',
          modelId: 'm-1',
          language: 'zh-CN',
        }),
      ).toBe('/h/box-1/api/voice/stream?target=note&modelId=m-1&language=zh-CN');
      expect(
        buildVoiceStreamUrl(DEFAULT_HOST, {
          target: 'note',
          language: '',
        }),
      ).toBe('/api/voice/stream?target=note&language=');
    });

    it('resolves noteDictationSttModelId over voiceSttModelId, falls back to legacy liveSttUrl, and maps transport pills', () => {
      const grpcModel = makePlannerModel({
        id: 'm-grpc',
        label: 'Parakeet 120M',
        sttStreamingMode: 'live_stt_grpc',
        sttMultilingual: false,
      });
      const realtimeModel = makePlannerModel({
        id: 'm-rt',
        modelId: 'gpt-4o-transcribe',
        label: 'GPT-4o Realtime',
        sttStreamingMode: 'openai_realtime',
        sttMultilingual: true,
      });
      const batchModel = makePlannerModel({
        id: 'm-batch',
        modelId: 'whisper-large-v3',
        label: 'Whisper Large',
        sttStreamingMode: 'batch',
        sttMultilingual: true,
      });

      const explicit = resolveNoteDictationConfig(
        {
          noteDictationSttModelId: 'm-rt',
          voiceSttModelId: 'm-batch',
          noteDictationLanguage: 'en-US',
        },
        [grpcModel, realtimeModel, batchModel],
      );
      expect(explicit).toMatchObject({
        available: true,
        modelRowId: 'm-rt',
        modelLabel: 'GPT-4o Realtime',
        mode: 'openai_realtime',
        transportLabel: 'Realtime',
        multilingual: true,
        defaultLanguage: 'en-US',
      });

      const inherited = resolveNoteDictationConfig(
        { noteDictationSttModelId: null, voiceSttModelId: 'm-grpc', noteDictationLanguage: '' },
        [grpcModel, batchModel],
      );
      expect(inherited).toMatchObject({
        available: true,
        modelRowId: 'm-grpc',
        mode: 'live_stt_grpc',
        transportLabel: 'Live Stream',
        multilingual: false,
      });

      const batchResolved = resolveNoteDictationConfig(
        { noteDictationSttModelId: 'm-batch', voiceSttModelId: null },
        [batchModel],
      );
      expect(batchResolved).toMatchObject({
        available: true,
        mode: 'batch',
        transportLabel: 'VAD',
        multilingual: true,
      });

      const legacy = resolveNoteDictationConfig(
        { noteDictationSttModelId: null, voiceSttModelId: null, voiceTtsModelId: null },
        [],
        { liveSttUrl: 'http://127.0.0.1:8786', liveSttModel: 'whisper-small' },
      );
      expect(legacy).toMatchObject({
        available: true,
        modelRowId: null,
        modelLabel: 'whisper-small',
        mode: 'batch',
        transportLabel: 'VAD',
      });

      const ttsOnly = resolveNoteDictationConfig(
        { noteDictationSttModelId: null, voiceSttModelId: null, voiceTtsModelId: 'm-tts' },
        [],
        { liveSttUrl: 'http://127.0.0.1:8786', liveSttModel: '' },
      );
      expect(ttsOnly.available).toBe(false);
    });

    it('builds bounded Whisper continuity prompt hints from note title and recent tail', () => {
      expect(buildDictationPromptHint('Architecture Notes.md', 'We migrated the relay to gRPC.')).toBe(
        'Architecture Notes: We migrated the relay to gRPC.',
      );
      expect(buildDictationPromptHint('', '')).toBeUndefined();
      const longTail = 'alpha beta gamma '.repeat(30);
      const hint = buildDictationPromptHint('Design.md', longTail, 80);
      expect(hint).toBeDefined();
      expect(hint!.length).toBeLessThanOrEqual(80);
      expect(hint!.startsWith('Design: ')).toBe(true);
    });
  });

  describe('streaming path (live_stt_grpc / openai_realtime)', () => {
    it('opens /api/voice/stream, connects WebKit silent gain, resamples 48kHz -> 16kHz PCM16, sends stop, and awaits final', async () => {
      const sockets: MockWebSocket[] = [];
      const deltas: string[] = [];
      const warnings: string[] = [];
      const levels: number[] = [];
      const statuses: string[] = [];
      const ended = vi.fn();

      const controller = new NoteDictationController({
        mode: 'live_stt_grpc',
        endpoint: hostEndpoint('mac-1', '/h/mac-1'),
        language: 'en-US',
        finalizeTimeoutMs: 500,
        createSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        onDelta: (text) => deltas.push(text),
        onWarning: (msg) => warnings.push(msg),
        onLevel: (lvl) => levels.push(lvl),
        onStatus: (st) => statuses.push(st),
        onEnded: ended,
      });

      await controller.start();

      expect(sockets).toHaveLength(1);
      const ws = sockets[0]!;
      expect(ws.url).toBe('/h/mac-1/api/voice/stream?target=note&language=en-US');
      expect(ws.binaryType).toBe('arraybuffer');

      // WebKit pull path: muted GainNode connected to hardware destination.
      expect(mockContext!.gainNodes).toHaveLength(1);
      expect(mockContext!.gainNodes[0]!.gain.setValueAtTime).toHaveBeenCalledWith(0, 0);
      expect(mockContext!.gainNodes[0]!.connectedTo).toContain(mockContext!.destination);

      ws.open();
      ws.emitJson({
        type: 'info',
        mode: 'live_stt_grpc',
        model: 'realtime_eou_120m-v1',
        hasPunctuation: false,
      });

      const worklet = mockContext!.workletNodes[0]!;
      // Feed 12,000 samples at 48 kHz (= 250 ms = exactly 4,000 samples at 16 kHz -> 1 binary frame of 8,000 bytes).
      const chunk48k = new Float32Array(12_000);
      for (let i = 0; i < chunk48k.length; i++) {
        chunk48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
      }
      worklet.emitFrame(chunk48k);

      expect(levels.some((l) => l > 0.2)).toBe(true);
      expect(ws.sentBinary).toHaveLength(1);
      expect(ws.sentBinary[0]!.byteLength).toBe(NOTE_DICTATION_FRAME_SAMPLES * 2);

      // Feed a partial 6,000-sample (125 ms -> 2,000 samples at 16 kHz) chunk — buffered until stop().
      worklet.emitFrame(new Float32Array(6_000).fill(0.25));
      expect(ws.sentBinary).toHaveLength(1);

      // Incoming deltas & warnings
      ws.emitJson({ type: 'delta', text: 'Hello' });
      ws.emitJson({ type: 'delta', text: ' world' });
      ws.emitJson({ type: 'warning', message: 'Server falling behind' });
      expect(deltas).toEqual(['Hello', ' world']);
      expect(warnings).toEqual(['Server falling behind']);

      // Stop: must flush remaining 2,000 samples, send `{ type: 'stop' }`, and wait for `{ type: 'final' }`.
      const stopPromise = controller.stop();
      expect(ws.sentBinary).toHaveLength(2);
      expect(ws.sentBinary[1]!.byteLength).toBe(2_000 * 2);
      expect(ws.sentText).toEqual([JSON.stringify({ type: 'stop' })]);
      expect(ended).not.toHaveBeenCalled();

      // Server flushes trailing final word before closing.
      ws.emitJson({ type: 'final', text: ' today' });
      await stopPromise;

      expect(deltas).toEqual(['Hello', ' world', ' today']);
      expect(mockTrack.stop).toHaveBeenCalledTimes(1);
      expect(ws.closeCalls.length).toBeGreaterThanOrEqual(1);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(statuses[statuses.length - 1]).toBe('stopped');
    });

    it('handles openai_realtime partial + commit + final cleanly', async () => {
      const sockets: MockWebSocket[] = [];
      const partials: string[] = [];
      const commits: string[] = [];

      const controller = new NoteDictationController({
        mode: 'openai_realtime',
        endpoint: DEFAULT_HOST,
        finalizeTimeoutMs: 500,
        createSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        onPartial: (text) => partials.push(text),
        onCommit: (text) => commits.push(text),
      });

      await controller.start();
      const ws = sockets[0]!;
      ws.open();
      ws.emitJson({ type: 'info', mode: 'openai_realtime', model: 'gpt-4o-transcribe' });
      ws.emitJson({ type: 'partial', text: 'Working on' });
      ws.emitJson({ type: 'commit', text: 'Working on the release.' });

      expect(partials).toEqual(['Working on']);
      expect(commits).toEqual(['Working on the release.']);

      const stopPromise = controller.stop();
      expect(ws.sentText).toEqual([JSON.stringify({ type: 'stop' })]);
      ws.emitJson({ type: 'commit', text: 'Last sentence.' });
      ws.emitJson({ type: 'final', text: '' });
      await stopPromise;

      expect(commits).toEqual(['Working on the release.', 'Last sentence.']);
    });

    it('falls back to batch-VAD automatically when server closes with BATCH_ONLY (4415)', async () => {
      const sockets: MockWebSocket[] = [];
      const batchStarted = vi.fn(async () => {});
      const batchStopped = vi.fn(async () => {});
      const infos: Array<{ mode: string; model: string }> = [];

      const controller = new NoteDictationController({
        mode: 'live_stt_grpc',
        endpoint: DEFAULT_HOST,
        transcribeBatch: async () => ({ text: 'ok' }),
        createSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        createLiveListen: () => ({
          start: batchStarted,
          stop: batchStopped,
        }),
        onInfo: (info) => infos.push(info),
      });

      await controller.start();
      sockets[0]!.serverClose(VoiceStreamCloseCode.BATCH_ONLY, 'batch only');
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.mode).toBe('batch');
      expect(batchStarted).toHaveBeenCalledTimes(1);
      expect(infos.some((i) => i.mode === 'batch')).toBe(true);

      await controller.stop();
      expect(batchStopped).toHaveBeenCalledTimes(1);
    });

    it('handles mid-session microphone track.onended cleanly', async () => {
      const sockets: MockWebSocket[] = [];
      const errors: string[] = [];
      const ended = vi.fn();

      const controller = new NoteDictationController({
        mode: 'live_stt_grpc',
        endpoint: DEFAULT_HOST,
        createSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        onError: (msg) => errors.push(msg),
        onEnded: ended,
      });

      await controller.start();
      sockets[0]!.open();
      mockTrack.onended?.();

      expect(errors).toEqual(['Microphone was disconnected.']);
      expect(ended).toHaveBeenCalledWith('mic_disconnected');
      expect(sockets[0]!.closeCalls).toHaveLength(1);
    });
  });

  describe('batch-VAD path & prose-safe filter', () => {
    it('commits chunks in strict sequential seq order even when chunk #2 resolves before chunk #1', async () => {
      let liveOpts: LiveListenOptions | null = null;
      const fakeLive: LiveListenControllerLike = {
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        flush: vi.fn(() => false),
      };

      const resolvers: Array<(res: VoiceTranscribeResponse) => void> = [];
      const batchCalls: Array<{ prompt?: string; language?: string; target?: string }> = [];
      const commits: string[] = [];

      const controller = new NoteDictationController({
        mode: 'batch',
        endpoint: DEFAULT_HOST,
        language: 'en',
        noteTitle: 'Sprint Plan.md',
        getContextTail: () => 'Goals for Q3',
        createLiveListen: (opts) => {
          liveOpts = opts;
          return fakeLive;
        },
        transcribeBatch: (_audio, opts) => {
          batchCalls.push({
            ...(opts?.prompt !== undefined ? { prompt: opts.prompt } : {}),
            ...(opts?.language !== undefined ? { language: opts.language } : {}),
            ...(opts?.target !== undefined ? { target: opts.target } : {}),
          });
          return new Promise<VoiceTranscribeResponse>((resolve) => {
            resolvers.push(resolve);
          });
        },
        onCommit: (text) => commits.push(text),
      });

      await controller.start();
      expect(liveOpts).not.toBeNull();

      // Emit chunk #0, #1, #2 concurrently while recording continues uninterrupted.
      liveOpts!.onUtterance({ audioBase64: 'AAA=', durationMs: 1200, voicedMs: 1000 });
      liveOpts!.onUtterance({ audioBase64: 'BBB=', durationMs: 1100, voicedMs: 900 });
      liveOpts!.onUtterance({ audioBase64: 'CCC=', durationMs: 900, voicedMs: 800 });

      expect(batchCalls).toHaveLength(3);
      expect(batchCalls[0]).toEqual({
        target: 'note',
        language: 'en',
        prompt: 'Sprint Plan: Goals for Q3',
      });

      // Resolve #2 first, then #1 (dropped hallucination), then #0 last!
      const flush = async (): Promise<void> => {
        await new Promise((r) => setTimeout(r, 0));
      };
      resolvers[2]!({ text: 'Third sentence.' });
      await flush();
      expect(commits).toEqual([]); // Must wait for #0 and #1

      resolvers[1]!({ text: '[BLANK_AUDIO]' });
      await flush();
      expect(commits).toEqual([]); // Still waiting for #0

      resolvers[0]!({ text: 'First sentence.' });
      await flush();

      // #0 committed first, #1 dropped cleanly without stalling, #2 committed second!
      expect(commits).toEqual(['First sentence.', 'Third sentence.']);

      await controller.stop();
      expect(fakeLive.flush).toHaveBeenCalledTimes(1);
      expect(fakeLive.stop).toHaveBeenCalledTimes(1);
    });

    it('prose filter keeps "Thank you" / "Right" / "Okay" while dropping [BLANK_AUDIO] and low confidence <= 0.35', () => {
      expect(judgeDictationUtterance({ text: 'Thank you' }).keep).toBe(true);
      expect(judgeDictationUtterance({ text: 'Thank you very much.' }).keep).toBe(true);
      expect(judgeDictationUtterance({ text: 'Right' }).keep).toBe(true);
      expect(judgeDictationUtterance({ text: 'Okay' }).keep).toBe(true);
      expect(judgeDictationUtterance({ text: 'Yeah, let us ship it.' }).keep).toBe(true);

      expect(judgeDictationUtterance({ text: '[BLANK_AUDIO]' }).keep).toBe(false);
      expect(judgeDictationUtterance({ text: '(music)' }).keep).toBe(false);
      expect(judgeDictationUtterance({ text: 'Thanks for watching!' }).keep).toBe(false);
      expect(judgeDictationUtterance({ text: '   ' }).keep).toBe(false);
      expect(
        judgeDictationUtterance({
          text: 'garbled noise',
          words: [
            { word: 'garbled', confidence: 0.25 },
            { word: 'noise', confidence: 0.35 },
          ],
        }).keep,
      ).toBe(false);
      expect(
        judgeDictationUtterance({
          text: 'clear speech',
          words: [
            { word: 'clear', confidence: 0.72 },
            { word: 'speech', confidence: 0.88 },
          ],
        }).keep,
      ).toBe(true);
    });

    it('SpeechEndpointer with NOTE_DICTATION_VAD_OPTIONS splits softly at a brief energy dip past 12s and hard-caps at 15s', () => {
      const vad = new SpeechEndpointer(NOTE_DICTATION_VAD_OPTIONS);
      expect(vad.push(0.2, 0)).toBe('speech_start');

      // Continuous speech up to 11.5s with a 150ms dip -> must NOT end (under 12s soft limit, < 800ms hangover).
      for (let t = 50; t <= 11_000; t += 50) {
        expect(vad.push(0.2, t)).toBeNull();
      }
      expect(vad.push(0.001, 11_050)).toBeNull();
      expect(vad.push(0.001, 11_200)).toBeNull();
      expect(vad.push(0.2, 11_250)).toBeNull();

      // Past 12s soft limit: a brief 120ms energy dip cleanly closes the chunk without waiting 800ms!
      for (let t = 11_300; t <= 12_100; t += 50) {
        expect(vad.push(0.2, t)).toBeNull();
      }
      expect(vad.push(0.001, 12_150)).toBeNull();
      expect(vad.push(0.001, 12_270)).toBe('speech_end');

      // Continuous speech with ZERO dips hard-caps at 15s.
      const vadHard = new SpeechEndpointer(NOTE_DICTATION_VAD_OPTIONS);
      expect(vadHard.push(0.2, 0)).toBe('speech_start');
      for (let t = 100; t < 15_000; t += 100) {
        expect(vadHard.push(0.2, t)).toBeNull();
      }
      expect(vadHard.push(0.2, 15_000)).toBe('speech_end');
    });
  });
});
