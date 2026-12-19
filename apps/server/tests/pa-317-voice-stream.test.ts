import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import * as grpc from '@grpc/grpc-js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  VOICE_STREAM_MAX_FRAME_BYTES,
  VoiceStreamClientMessage,
  VoiceStreamCloseCode,
  VoiceStreamQuery,
  VoiceStreamServerMessage,
  isLocalOrPrivateGrpcHost,
  parseVoiceStreamClientMessage,
  parseVoiceStreamServerMessage,
  resolveLiveSttGrpcTarget,
  type VoiceStreamServerMessage as VoiceStreamServerMessageType,
} from '@pocketagent/protocol';
import { encryptSecret } from '@pocketagent/node-kit';
import {
  insertPlannerModel,
  insertPlannerProvider,
  writePlannerNoteDictationLanguage,
  writePlannerNoteDictationSttModelId,
  writePlannerVoiceSttModelId,
} from '../src/planner/store.js';
import {
  LanguageTagStripper,
  createLiveSttGrpcChannelCredentials,
  loadLiveSttGrpcPackage,
  startLiveSttGrpcStream,
  stripLanguageTag,
} from '../src/voice/live-stt-grpc-stream.js';
import {
  clearDiscoveredLiveSttGrpcPort,
  recordDiscoveredLiveSttGrpcPort,
  resolveNoteDictationSttTarget,
} from '../src/voice/voice-provider-client.js';
import {
  buildOpenAiRealtimeUrl,
  buildTranscriptionSessionUpdate,
  mapOpenAiRealtimeEvent,
} from '../src/voice/openai-realtime-stream.js';
import { authHeaders, createTestApp, sleep, TEST_TOKEN, waitFor, type TestApp } from './helpers.js';

const ENC_KEY_BUF = Buffer.alloc(32, 0x42);
const ENC_KEY_B64 = ENC_KEY_BUF.toString('base64');

// ---------------------------------------------------------------------------
// Mock live-stt gRPC server helper (`@grpc/grpc-js`)
// ---------------------------------------------------------------------------

interface RecordedGrpcCall {
  metadata: Record<string, string | Buffer>;
  config: Record<string, unknown> | null;
  audioChunks: Buffer[];
  halfClosed: boolean;
  cancelled: boolean;
}

type MockGrpcTranscribeHandler = (
  call: grpc.ServerDuplexStream<any, any>,
  recorded: RecordedGrpcCall,
) => void;

async function startMockLiveSttGrpcServer(
  onCall: MockGrpcTranscribeHandler,
): Promise<{
  address: string;
  calls: RecordedGrpcCall[];
  close: () => Promise<void>;
}> {
  const pkg = loadLiveSttGrpcPackage();
  const server = new grpc.Server();
  const calls: RecordedGrpcCall[] = [];

  server.addService(pkg.livestt.v1.StreamingASR.service, {
    Transcribe(call: grpc.ServerDuplexStream<any, any>) {
      const metadata: Record<string, string | Buffer> = {};
      for (const [k, v] of Object.entries(call.metadata.getMap())) {
        metadata[k] = v;
      }
      const recorded: RecordedGrpcCall = {
        metadata,
        config: null,
        audioChunks: [],
        halfClosed: false,
        cancelled: false,
      };
      calls.push(recorded);
      const origEnd = call.end.bind(call);
      let serverEnded = false;
      call.end = ((...args: any[]) => {
        serverEnded = true;
        return (origEnd as (...a: any[]) => any)(...args);
      }) as typeof call.end;
      call.on('cancelled', () => {
        if (!serverEnded) {
          recorded.cancelled = true;
        }
      });
      call.on('end', () => {
        if (!call.cancelled && !recorded.cancelled) {
          recorded.halfClosed = true;
        }
      });
      onCall(call, recorded);
    },
    GetServerInfo(_call: unknown, callback: grpc.sendUnaryData<any>) {
      callback(null, { default_model: 'realtime_eou_120m-v1' });
    },
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (err, boundPort) => {
        if (err) reject(err);
        else resolve(boundPort);
      },
    );
  });

  return {
    address: `127.0.0.1:${port}`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.tryShutdown(() => resolve());
        // Force-close if a test left an open call so teardown never stalls.
        setTimeout(() => {
          server.forceShutdown();
          resolve();
        }, 500).unref?.();
      }),
  };
}

// ---------------------------------------------------------------------------
// Mock OpenAI /v1/realtime WebSocket server helper (`ws`)
// ---------------------------------------------------------------------------

interface RecordedRealtimeConnection {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  received: Record<string, unknown>[];
  closed: boolean;
}

type MockRealtimeHandler = (
  ws: WebSocket,
  recorded: RecordedRealtimeConnection,
) => void;

async function startMockRealtimeServer(
  onConnection: MockRealtimeHandler,
): Promise<{
  baseUrl: string;
  connections: RecordedRealtimeConnection[];
  close: () => Promise<void>;
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const connections: RecordedRealtimeConnection[] = [];

  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const { port } = wss.address() as AddressInfo;

  wss.on('connection', (ws, req) => {
    const recorded: RecordedRealtimeConnection = {
      url: req.url ?? '',
      headers: req.headers,
      received: [],
      closed: false,
    };
    connections.push(recorded);
    ws.on('close', () => {
      recorded.closed = true;
    });
    onConnection(ws, recorded);
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// Browser-side WS test client helper
// ---------------------------------------------------------------------------

interface VoiceStreamClient {
  ws: WebSocket;
  messages: VoiceStreamServerMessageType[];
  closed: Promise<{ code: number; reason: string }>;
  sendAudio: (pcm: Buffer) => void;
  sendStop: () => void;
  sendText: (text: string) => void;
}

function openVoiceStream(
  wsBaseUrl: string,
  queryString = '',
  headers: Record<string, string> = {},
): Promise<VoiceStreamClient> {
  const url = `${wsBaseUrl}/api/voice/stream${queryString ? `?${queryString}` : ''}`;
  const ws = new WebSocket(url, { headers });
  const messages: VoiceStreamServerMessageType[] = [];
  let resolveClosed!: (v: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((r) => {
    resolveClosed = r;
  });

  ws.on('message', (raw) => {
    const parsed = JSON.parse(raw.toString('utf8'));
    messages.push(VoiceStreamServerMessage.parse(parsed));
  });
  ws.once('close', (code, reasonBuf) => {
    resolveClosed({ code, reason: reasonBuf.toString('utf8') });
  });

  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      resolve({
        ws,
        messages,
        closed,
        sendAudio: (pcm) => ws.send(pcm, { binary: true }),
        sendStop: () => ws.send(JSON.stringify({ type: 'stop' })),
        sendText: (text) => ws.send(text),
      });
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`HTTP ${res.statusCode}`));
    });
    ws.once('error', reject);
  });
}

// ---------------------------------------------------------------------------
// 1. Unit tests for protocol schemas & pure helpers
// ---------------------------------------------------------------------------

describe('PA-317: Protocol schemas and pure streaming helpers', () => {
  it('validates client/server schemas and query parameters', () => {
    expect(parseVoiceStreamClientMessage({ type: 'stop' })).toEqual({ type: 'stop' });
    expect(parseVoiceStreamClientMessage({ type: 'unknown' })).toBeNull();
    expect(VoiceStreamClientMessage.safeParse({ type: 'stop' }).success).toBe(true);

    const serverSamples: VoiceStreamServerMessageType[] = [
      {
        type: 'info',
        mode: 'live_stt_grpc',
        model: 'realtime_eou_120m-v1',
        hasPunctuation: false,
        supportsTurnDetection: true,
      },
      { type: 'delta', text: ' sen' },
      { type: 'partial', text: 'hello' },
      { type: 'commit', text: 'hello world' },
      { type: 'eou' },
      { type: 'status', state: 'buffering' },
      { type: 'warning', message: 'unsupported language' },
      { type: 'final', text: ' world' },
    ];
    for (const sample of serverSamples) {
      expect(parseVoiceStreamServerMessage(sample)).toEqual(sample);
    }
    expect(parseVoiceStreamServerMessage({ type: 'bogus' })).toBeNull();

    // Explicit empty language string is accepted (overrides Settings default to auto-detect)
    expect(VoiceStreamQuery.parse({ target: 'note', language: '' })).toEqual({
      target: 'note',
      language: '',
    });
    expect(VoiceStreamQuery.parse({ target: 'voice', language: 'zh-CN', modelId: 'm1' })).toEqual({
      target: 'voice',
      language: 'zh-CN',
      modelId: 'm1',
    });
    expect(VoiceStreamQuery.safeParse({ target: 'invalid' }).success).toBe(false);
    expect(VoiceStreamQuery.safeParse({ language: 'bad lang!' }).success).toBe(false);
  });

  it('strips leaked Nemotron BCP-47 tags without corrupting word boundaries or uppercase tags', () => {
    expect(stripLanguageTag('her eyes. <en-US> It is certainly')).toBe(
      'her eyes. It is certainly',
    );
    expect(stripLanguageTag('And once they have these tools. <en-US>')).toBe(
      'And once they have these tools.',
    );
    expect(stripLanguageTag('Hello there<en-US>')).toBe('Hello there');
    expect(stripLanguageTag(' <en-US>')).toBe('');
    expect(stripLanguageTag('<en-US>')).toBe('');
    expect(stripLanguageTag(' <en-US> It')).toBe(' It');
    expect(stripLanguageTag('<zh-Hans-CN> 你好')).toBe(' 你好');
    expect(stripLanguageTag('check the <DIV> tag')).toBe('check the <DIV> tag');
    expect(stripLanguageTag(' sen')).toBe(' sen');
    expect(['her eyes.', stripLanguageTag(' <en-US>'), ' It is'].join('')).toBe('her eyes. It is');

    // Cross-delta carry-over stripper handles tags split across consecutive deltas
    // while preserving SentencePiece leading whitespace and non-tag '<' text.
    const s1 = new LanguageTagStripper();
    expect([s1.feed(' sen'), s1.feed('ior man'), s1.feed('age'), s1.flush()].join('')).toBe(
      ' senior manage',
    );

    const s2 = new LanguageTagStripper();
    expect([s2.feed('her eyes. <en'), s2.feed('-US> It is'), s2.flush()].join('')).toBe(
      'her eyes. It is',
    );

    const s3 = new LanguageTagStripper();
    expect(
      [s3.feed('hello'), s3.feed(' <'), s3.feed('en-'), s3.feed('US>'), s3.feed(' world'), s3.flush()].join(''),
    ).toBe('hello world');

    const s4 = new LanguageTagStripper();
    expect([s4.feed('check <'), s4.feed('DIV> tag'), s4.flush()].join('')).toBe('check <DIV> tag');

    const s5 = new LanguageTagStripper();
    expect([s5.feed('x <'), s5.feed(' 5'), s5.flush()].join('')).toBe('x < 5');

    const s6 = new LanguageTagStripper();
    expect([s6.feed('a <en'), s6.flush()].join('')).toBe('a <en');
  });

  it('resolves gRPC TLS vs plaintext schemes, local/private hosts, and real gRPC channel credentials', () => {
    expect(resolveLiveSttGrpcTarget('http://127.0.0.1:8000', null, null)).toEqual({
      address: '127.0.0.1:50051',
      host: '127.0.0.1',
      port: 50051,
      useTls: false,
    });
    expect(resolveLiveSttGrpcTarget('https://stt.example.com:8443/v1', null, null)).toEqual({
      address: 'stt.example.com:50051',
      host: 'stt.example.com',
      port: 50051,
      useTls: true,
    });
    expect(resolveLiveSttGrpcTarget('https://stt.example.com', null, 50056)).toEqual({
      address: 'stt.example.com:50056',
      host: 'stt.example.com',
      port: 50056,
      useTls: true,
    });
    expect(
      resolveLiveSttGrpcTarget('http://127.0.0.1:8000', 'grpcs://stt.example.com:50051', null),
    ).toEqual({
      address: 'stt.example.com:50051',
      host: 'stt.example.com',
      port: 50051,
      useTls: true,
    });
    expect(
      resolveLiveSttGrpcTarget('https://stt.example.com', 'grpc://10.0.0.5:50051', null),
    ).toEqual({
      address: '10.0.0.5:50051',
      host: '10.0.0.5',
      port: 50051,
      useTls: false,
    });
    expect(
      resolveLiveSttGrpcTarget('https://stt.example.com', '10.0.0.5:50051', null),
    ).toEqual({
      address: '10.0.0.5:50051',
      host: '10.0.0.5',
      port: 50051,
      useTls: false,
    });
    expect(
      resolveLiveSttGrpcTarget('http://127.0.0.1:8000', 'grpcs://[::1]:50060', null),
    ).toEqual({
      address: '[::1]:50060',
      host: '::1',
      port: 50060,
      useTls: true,
    });
    expect(resolveLiveSttGrpcTarget('http://127.0.0.1:8000', 'ftp://bad.host:50051', null)).toBeNull();

    // Local / private hosts allowed for plaintext metadata
    for (const host of [
      '127.0.0.1',
      '127.1.2.3',
      '::1',
      '[::1]',
      'localhost',
      'api.localhost',
      '10.0.0.5',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.50',
      '169.254.1.10',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.5',
      'voice.local',
      'voice.local.',
      'live-stt',
      'gpu01',
    ]) {
      expect(isLocalOrPrivateGrpcHost(host), host).toBe(true);
    }

    // Non-local / public hosts where plaintext API key must be refused
    for (const host of [
      '',
      'stt.example.com',
      'voice.lan',
      '8.8.8.8',
      '172.15.0.1',
      '172.32.0.1',
      '203.0.113.10',
      '2001:4860:4860::8888',
      '::ffff:8.8.8.8',
      '2130706433',
      '0x7f000001',
    ]) {
      expect(isLocalOrPrivateGrpcHost(host), host).toBe(false);
    }

    // Real @grpc/grpc-js ChannelCredentials security check
    expect(createLiveSttGrpcChannelCredentials(true)._isSecure()).toBe(true);
    expect(createLiveSttGrpcChannelCredentials(false)._isSecure()).toBe(false);
  });

  it('derives OpenAI /v1/realtime WS URLs and session.update payloads cleanly', () => {
    expect(buildOpenAiRealtimeUrl('https://api.openai.com/v1', 'gpt-4o-transcribe')).toBe(
      'wss://api.openai.com/v1/realtime?model=gpt-4o-transcribe',
    );
    expect(buildOpenAiRealtimeUrl('https://api.openai.com', 'gpt-4o-transcribe')).toBe(
      'wss://api.openai.com/v1/realtime?model=gpt-4o-transcribe',
    );
    expect(buildOpenAiRealtimeUrl('http://127.0.0.1:8080/', 'lfm2.5-audio-1.5b-realtime')).toBe(
      'ws://127.0.0.1:8080/v1/realtime?model=lfm2.5-audio-1.5b-realtime',
    );
    expect(buildOpenAiRealtimeUrl('http://127.0.0.1:8080/v1/', 'm1')).toBe(
      'ws://127.0.0.1:8080/v1/realtime?model=m1',
    );
    expect(buildOpenAiRealtimeUrl('ws://127.0.0.1:8080/v1/realtime', 'm1')).toBe(
      'ws://127.0.0.1:8080/v1/realtime?model=m1',
    );
    expect(() => buildOpenAiRealtimeUrl('ftp://example.com', 'm1')).toThrow();

    expect(buildTranscriptionSessionUpdate('lfm2.5-audio-1.5b-realtime', '')).toEqual({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            turn_detection: null,
            transcription: { model: 'lfm2.5-audio-1.5b-realtime' },
          },
        },
      },
    });
    expect(buildTranscriptionSessionUpdate('lfm2.5-audio-1.5b-realtime', 'en')).toEqual({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            turn_detection: null,
            transcription: { model: 'lfm2.5-audio-1.5b-realtime', language: 'en' },
          },
        },
      },
    });

    expect(
      mapOpenAiRealtimeEvent(
        { type: 'conversation.item.input_audio_transcription.delta', delta: 'hel' },
        '',
      ),
    ).toMatchObject({ nextPartial: 'hel', partial: 'hel' });
    expect(
      mapOpenAiRealtimeEvent(
        { type: 'conversation.item.input_audio_transcription.delta', delta: 'lo' },
        'hel',
      ),
    ).toMatchObject({ nextPartial: 'hello', partial: 'hello' });
    expect(
      mapOpenAiRealtimeEvent(
        { type: 'conversation.item.input_audio_transcription.completed', transcript: '  hello  ' },
        'hello',
      ),
    ).toMatchObject({ nextPartial: '', commit: 'hello', status: 'idle', completed: true });
    expect(
      mapOpenAiRealtimeEvent(
        { type: 'conversation.item.input_audio_transcription.failed', error: { message: 'boom' } },
        'hel',
      ),
    ).toMatchObject({ nextPartial: '', warning: 'boom', status: 'idle', failed: true });
    expect(
      mapOpenAiRealtimeEvent({ type: 'error', error: { message: 'rate limited' } }, 'hel'),
    ).toMatchObject({ nextPartial: 'hel', warning: 'rate limited', isError: true });
  });
});

// ---------------------------------------------------------------------------
// 2. End-to-end live-stt gRPC relay tests
// ---------------------------------------------------------------------------

describe('PA-317: GET /api/voice/stream — live-stt gRPC relay', () => {
  let t: TestApp;
  let wsBaseUrl: string;
  let logs: string;

  beforeEach(async () => {
    logs = '';
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logs += chunk.toString('utf8');
        cb();
      },
    });
    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      {
        voiceStreamOptions: {
          finalizeTimeoutMs: 1_500,
          idleTimeoutMs: 5_000,
        },
      },
    );
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    wsBaseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await t.cleanup();
  });

  function seedLiveSttModel(opts: {
    grpcAddress: string;
    modelId: string;
    streamingMode?: 'live_stt_grpc' | 'batch';
    apiKey?: string | null;
    assignTo?: 'note' | 'voice' | 'none';
    hasEou?: boolean;
    hasPunctuation?: boolean;
  }) {
    const providerId = crypto.randomUUID();
    const modelRowId = crypto.randomUUID();
    insertPlannerProvider(t.db, {
      id: providerId,
      label: 'Test Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://127.0.0.1:8000',
      grpcUrl: opts.grpcAddress,
      endpoints: ['openai'],
      secretCiphertext: opts.apiKey ? encryptSecret(opts.apiKey, ENC_KEY_BUF) : null,
      allowUnattended: false,
      sortOrder: 1,
      createdAt: Date.now(),
    });
    insertPlannerModel(t.db, {
      id: modelRowId,
      providerId,
      modelId: opts.modelId,
      label: opts.modelId,
      supportsEffort: false,
      defaultEffort: null,
      capabilities: ['stt'],
      sttStreamingMode: opts.streamingMode ?? 'live_stt_grpc',
      sttHasEou: opts.hasEou ?? true,
      sttHasPunctuation: opts.hasPunctuation ?? false,
      sttMultilingual: false,
      sortOrder: 1,
      createdAt: Date.now(),
    });
    if (opts.assignTo === 'note') {
      writePlannerNoteDictationSttModelId(t.db, modelRowId);
    } else if (opts.assignTo === 'voice') {
      writePlannerVoiceSttModelId(t.db, modelRowId);
    }
    return { providerId, modelRowId };
  }

  it('bridges handshake, Ready capabilities, subword deltas without extra spaces, Nemotron tags, EOU, Recycled, Warning, and clean stop Final flush with zero audio/transcript in logs', async () => {
    const SECRET_PCM = Buffer.from('SECRET_PCM_AUDIO_PA317_GRPC_0001');
    const SECRET_DELTA_TAIL = 'SECRET_DELTA_PA317_TOKEN';
    const SECRET_FINAL_WORD = ' SECRET_FINAL_PA317_WORD';

    const mockGrpc = await startMockLiveSttGrpcServer((call, recorded) => {
      call.on('data', (req: any) => {
        if (req.config) {
          recorded.config = req.config;
          call.write({
            ready: {
              model: req.config.model || 'realtime_eou_120m-v1',
              supports_turn_detection: true,
              has_punctuation: false,
              model_chunk_ms: 160,
              accepted_sample_rate_hz: 16000,
            },
          });
        } else if (req.audio && req.audio.length > 0) {
          recorded.audioChunks.push(Buffer.from(req.audio));
          if (recorded.audioChunks.length === 1) {
            // Subword deltas with leading-space boundary semantics:
            // " sen" + "ior man" + "age" -> " senior manage"
            call.write({ delta: { text: ' sen' } });
            call.write({ delta: { text: 'ior man' } });
            call.write({ delta: { text: 'age' } });
            // Nemotron leaked BCP-47 tags (both inline and split across deltas):
            call.write({ delta: { text: ' her eyes. <en' } });
            call.write({ delta: { text: '-US> It is' } });
            call.write({ delta: { text: ' <en-US>' } });
            call.write({ delta: { text: ` ${SECRET_DELTA_TAIL}` } });
            // Non-fatal worker rotation (must keep stream open & log metadata only):
            call.write({
              recycled: {
                reason: 'RECYCLE_REASON_EOU_OPPORTUNISTIC',
                gap_sec: 0,
                at_audio_sec: 12.5,
                warm: true,
              },
            });
            // Non-fatal warning:
            call.write({
              warning: {
                code: 'WARNING_CODE_FALLING_BEHIND',
                message: 'decode slightly behind',
                behind_sec: 0.4,
              },
            });
            // End of utterance:
            call.write({ eou: { at_sec: 2.1 } });
          }
        }
      });
      call.on('end', () => {
        call.write({
          final: {
            text: `${SECRET_FINAL_WORD} <en-US>`,
            total_audio_sec: 3.0,
            worker_generations: 2,
          },
        });
        call.end();
      });
    });

    try {
      seedLiveSttModel({
        grpcAddress: mockGrpc.address,
        modelId: 'realtime_eou_120m-v1',
        apiKey: 'grpc-secret-key-pa317',
        assignTo: 'note',
      });
      writePlannerNoteDictationLanguage(t.db, 'en-US');

      const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => client.messages.some((m) => m.type === 'info'));

      // Verify gRPC StreamConfig and authorization metadata
      expect(mockGrpc.calls).toHaveLength(1);
      const grpcCall = mockGrpc.calls[0]!;
      expect(grpcCall.metadata.authorization).toBe('grpc-secret-key-pa317');
      expect(grpcCall.config).toMatchObject({
        encoding: 'AUDIO_ENCODING_LINEAR16',
        sample_rate_hz: 16000,
        language: 'en-US',
        model: 'realtime_eou_120m-v1',
        enable_word_timestamps: false,
      });
      expect(typeof grpcCall.config?.call_id).toBe('string');
      expect((grpcCall.config?.call_id as string).length).toBeGreaterThan(0);

      // Verify Ready -> info capability propagation
      expect(client.messages.find((m) => m.type === 'info')).toEqual({
        type: 'info',
        mode: 'live_stt_grpc',
        model: 'realtime_eou_120m-v1',
        hasPunctuation: false,
        supportsTurnDetection: true,
      });

      // Stream raw PCM16 binary frame
      client.sendAudio(SECRET_PCM);
      await waitFor(() => client.messages.some((m) => m.type === 'eou'));

      // Verify exact raw audio bytes reached gRPC
      expect(grpcCall.audioChunks).toHaveLength(1);
      expect(grpcCall.audioChunks[0]!.equals(SECRET_PCM)).toBe(true);

      // Subword deltas concatenated with NO separator preserve exact boundaries & strip <en-US>
      const deltas = client.messages.filter((m) => m.type === 'delta');
      const firstThree = deltas.slice(0, 3).map((d) => d.text).join('');
      expect(firstThree).toBe(' senior manage');
      const allDeltaText = deltas.map((d) => d.text).join('');
      expect(allDeltaText).toBe(` senior manage her eyes. It is ${SECRET_DELTA_TAIL}`);
      expect(allDeltaText).not.toContain('<en-US>');

      // Non-fatal warning relayed without closing stream
      expect(client.messages).toContainEqual({
        type: 'warning',
        message: 'decode slightly behind',
      });
      expect(client.ws.readyState).toBe(WebSocket.OPEN);

      // Clean stop -> half-close -> Final flushed before close(1000)
      client.sendStop();
      const closeEv = await client.closed;
      expect(closeEv.code).toBe(1000);
      expect(grpcCall.halfClosed).toBe(true);
      expect(grpcCall.cancelled).toBe(false);
      expect(client.messages).toContainEqual({
        type: 'final',
        text: SECRET_FINAL_WORD,
      });

      // Zero audio bytes, base64 audio, transcript text, or API key in server logs!
      expect(logs).toContain('voice stream opened');
      expect(logs).toContain('live-stt worker recycled');
      expect(logs).toContain('voice stream closed');
      expect(logs).not.toContain(SECRET_PCM.toString('utf8'));
      expect(logs).not.toContain(SECRET_PCM.toString('base64'));
      expect(logs).not.toContain(SECRET_DELTA_TAIL);
      expect(logs).not.toContain(SECRET_FINAL_WORD.trim());
      expect(logs).not.toContain('senior manage');
      expect(logs).not.toContain('grpc-secret-key-pa317');
    } finally {
      await mockGrpc.close();
    }
  });

  it('omits authorization metadata when no API key is configured and lets language="" override Settings default to auto-detect', async () => {
    const mockGrpc = await startMockLiveSttGrpcServer((call, recorded) => {
      call.on('data', (req: any) => {
        if (req.config) {
          recorded.config = req.config;
          call.write({
            ready: {
              model: req.config.model,
              supports_turn_detection: false,
              has_punctuation: true,
            },
          });
        }
      });
      call.on('end', () => {
        call.write({ final: { text: '' } });
        call.end();
      });
    });

    try {
      seedLiveSttModel({
        grpcAddress: mockGrpc.address,
        modelId: 'nemotron-3.5-asr-streaming-0.6b',
        apiKey: null,
        assignTo: 'note',
        hasEou: false,
        hasPunctuation: true,
      });
      writePlannerNoteDictationLanguage(t.db, 'en-US');

      // Explicit empty `language=` overrides Settings default 'en-US' to '' (auto-detect)
      const client = await openVoiceStream(
        wsBaseUrl,
        'target=note&language=',
        authHeaders(t.cookie),
      );
      await waitFor(() => client.messages.some((m) => m.type === 'info'));

      const grpcCall = mockGrpc.calls[0]!;
      expect(grpcCall.metadata.authorization).toBeUndefined();
      expect(grpcCall.config?.language).toBe('');
      expect(client.messages.find((m) => m.type === 'info')).toEqual({
        type: 'info',
        mode: 'live_stt_grpc',
        model: 'nemotron-3.5-asr-streaming-0.6b',
        hasPunctuation: true,
        supportsTurnDetection: false,
      });

      client.sendStop();
      expect((await client.closed).code).toBe(1000);
    } finally {
      await mockGrpc.close();
    }
  });

  it('surfaces gRPC init errors (INVALID_ARGUMENT, RESOURCE_EXHAUSTED, UNAVAILABLE) as warning + close code', async () => {
    const cases: Array<{
      grpcCode: grpc.status;
      detail: string;
      expectedCloseCode: number;
    }> = [
      {
        grpcCode: grpc.status.INVALID_ARGUMENT,
        detail: "parakeet: unknown target_lang 'zh'",
        expectedCloseCode: VoiceStreamCloseCode.UPSTREAM_ERROR,
      },
      {
        grpcCode: grpc.status.RESOURCE_EXHAUSTED,
        detail: 'at capacity, try again shortly',
        expectedCloseCode: VoiceStreamCloseCode.UNAVAILABLE,
      },
      {
        grpcCode: grpc.status.UNAVAILABLE,
        detail: 'draining',
        expectedCloseCode: VoiceStreamCloseCode.UNAVAILABLE,
      },
    ];

    for (const tc of cases) {
      const mockGrpc = await startMockLiveSttGrpcServer((call) => {
        call.on('data', () => {
          call.emit('error', {
            code: tc.grpcCode,
            details: tc.detail,
            message: tc.detail,
          });
        });
      });

      try {
        seedLiveSttModel({
          grpcAddress: mockGrpc.address,
          modelId: 'realtime_eou_120m-v1',
          assignTo: 'note',
        });

        const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
        const closeEv = await client.closed;
        expect(closeEv.code).toBe(tc.expectedCloseCode);
        expect(client.messages).toContainEqual({
          type: 'warning',
          message: tc.detail,
        });
      } finally {
        await mockGrpc.close();
      }
    }
  });

  it('cancels the upstream gRPC call immediately on abrupt browser disconnect', async () => {
    const mockGrpc = await startMockLiveSttGrpcServer((call, recorded) => {
      call.on('data', (req: any) => {
        if (req.config) {
          recorded.config = req.config;
          call.write({
            ready: {
              model: 'realtime_eou_120m-v1',
              supports_turn_detection: true,
              has_punctuation: false,
            },
          });
        }
      });
    });

    try {
      seedLiveSttModel({
        grpcAddress: mockGrpc.address,
        modelId: 'realtime_eou_120m-v1',
        assignTo: 'note',
      });

      const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => client.messages.some((m) => m.type === 'info'));
      expect(mockGrpc.calls[0]!.cancelled).toBe(false);

      // Abruptly terminate browser WS without sending `{ type: 'stop' }`
      client.ws.terminate();
      await waitFor(() => mockGrpc.calls[0]!.cancelled === true);
      expect(mockGrpc.calls[0]!.cancelled).toBe(true);
    } finally {
      await mockGrpc.close();
    }
  });

  it('resolves target=voice separately from target=note and supports modelId override', async () => {
    const noteGrpc = await startMockLiveSttGrpcServer((call, recorded) => {
      call.on('data', (req: any) => {
        if (req.config) {
          recorded.config = req.config;
          call.write({ ready: { model: req.config.model, supports_turn_detection: true, has_punctuation: false } });
        }
      });
      call.on('end', () => {
        call.write({ final: { text: '' } });
        call.end();
      });
    });
    const voiceGrpc = await startMockLiveSttGrpcServer((call, recorded) => {
      call.on('data', (req: any) => {
        if (req.config) {
          recorded.config = req.config;
          call.write({ ready: { model: req.config.model, supports_turn_detection: false, has_punctuation: true } });
        }
      });
      call.on('end', () => {
        call.write({ final: { text: '' } });
        call.end();
      });
    });

    try {
      const noteModel = seedLiveSttModel({
        grpcAddress: noteGrpc.address,
        modelId: 'realtime_eou_120m-v1',
        assignTo: 'note',
      });
      seedLiveSttModel({
        grpcAddress: voiceGrpc.address,
        modelId: 'nemotron-3.5-asr-streaming-0.6b',
        assignTo: 'voice',
      });
      writePlannerNoteDictationLanguage(t.db, 'fr-FR');

      // target=voice uses voiceSttModelId and ignores noteDictationLanguage
      const voiceClient = await openVoiceStream(wsBaseUrl, 'target=voice', authHeaders(t.cookie));
      await waitFor(() => voiceClient.messages.some((m) => m.type === 'info'));
      expect(voiceGrpc.calls).toHaveLength(1);
      expect(voiceGrpc.calls[0]!.config?.model).toBe('nemotron-3.5-asr-streaming-0.6b');
      expect(voiceGrpc.calls[0]!.config?.language).toBe('');
      voiceClient.sendStop();
      await voiceClient.closed;

      // modelId override on target=voice can point directly to the note model row
      const overrideClient = await openVoiceStream(
        wsBaseUrl,
        `target=voice&modelId=${encodeURIComponent(noteModel.modelRowId)}`,
        authHeaders(t.cookie),
      );
      await waitFor(() => overrideClient.messages.some((m) => m.type === 'info'));
      expect(noteGrpc.calls).toHaveLength(1);
      expect(noteGrpc.calls[0]!.config?.model).toBe('realtime_eou_120m-v1');
      overrideClient.sendStop();
      await overrideClient.closed;
    } finally {
      await noteGrpc.close();
      await voiceGrpc.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. End-to-end OpenAI /v1/realtime streaming relay tests
// ---------------------------------------------------------------------------

describe('PA-317: GET /api/voice/stream — OpenAI /v1/realtime relay', () => {
  let t: TestApp;
  let wsBaseUrl: string;
  let logs: string;

  beforeEach(async () => {
    logs = '';
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logs += chunk.toString('utf8');
        cb();
      },
    });
    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      {
        voiceStreamOptions: {
          realtimeCommitIntervalMs: 80,
          realtimeOpenTimeoutMs: 2_000,
          finalizeTimeoutMs: 1_500,
          idleTimeoutMs: 5_000,
        },
      },
    );
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    wsBaseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await t.cleanup();
  });

  function seedRealtimeModel(opts: {
    baseUrl: string;
    modelId: string;
    apiKey?: string | null;
  }) {
    const providerId = crypto.randomUUID();
    const modelRowId = crypto.randomUUID();
    insertPlannerProvider(t.db, {
      id: providerId,
      label: 'Test Realtime Provider',
      kind: 'openai-compatible',
      baseUrl: opts.baseUrl,
      endpoints: ['openai'],
      secretCiphertext: opts.apiKey ? encryptSecret(opts.apiKey, ENC_KEY_BUF) : null,
      allowUnattended: false,
      sortOrder: 1,
      createdAt: Date.now(),
    });
    insertPlannerModel(t.db, {
      id: modelRowId,
      providerId,
      modelId: opts.modelId,
      label: opts.modelId,
      supportsEffort: false,
      defaultEffort: null,
      capabilities: ['stt'],
      sttStreamingMode: 'openai_realtime',
      sttHasEou: false,
      sttHasPunctuation: true,
      sttMultilingual: true,
      sortOrder: 1,
      createdAt: Date.now(),
    });
    writePlannerNoteDictationSttModelId(t.db, modelRowId);
    return { providerId, modelRowId };
  }

  it('performs session.update passive transcription handshake, appends audio, commits only when new audio arrives, relays partial/commit/error, flushes on stop, and logs zero secrets/transcripts', async () => {
    const SECRET_PCM_1 = Buffer.from('SECRET_RT_AUDIO_CHUNK_1_PA317___');
    const SECRET_PCM_2 = Buffer.from('SECRET_RT_AUDIO_CHUNK_2_PA317___');
    const SECRET_PARTIAL = 'SECRET_RT_PARTIAL_PA317';
    const SECRET_COMMIT_1 = 'SECRET_RT_COMMIT_ONE_PA317';
    const SECRET_COMMIT_2 = 'SECRET_RT_COMMIT_TWO_PA317';

    let commitIndex = 0;
    const mockRt = await startMockRealtimeServer((ws, recorded) => {
      ws.send(JSON.stringify({ type: 'session.created', session: { id: 'sess_1' } }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        recorded.received.push(msg);

        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated', session: msg.session }));
          return;
        }
        if (msg.type === 'input_audio_buffer.commit') {
          commitIndex += 1;
          if (commitIndex === 1) {
            ws.send(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.delta',
                delta: SECRET_PARTIAL.slice(0, 10),
              }),
            );
            ws.send(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.delta',
                delta: SECRET_PARTIAL.slice(10),
              }),
            );
            ws.send(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.completed',
                transcript: SECRET_COMMIT_1,
              }),
            );
            // Mid-session non-fatal error event -> relayed as warning
            ws.send(
              JSON.stringify({
                type: 'error',
                error: { message: 'minor upstream hiccup' },
              }),
            );
          } else if (commitIndex === 2) {
            ws.send(
              JSON.stringify({
                type: 'conversation.item.input_audio_transcription.completed',
                transcript: SECRET_COMMIT_2,
              }),
            );
          }
        }
      });
    });

    try {
      seedRealtimeModel({
        baseUrl: mockRt.baseUrl,
        modelId: 'lfm2.5-audio-1.5b-realtime',
        apiKey: 'rt-secret-bearer-pa317',
      });
      writePlannerNoteDictationLanguage(t.db, 'en');

      const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => client.messages.some((m) => m.type === 'info'));

      expect(mockRt.connections).toHaveLength(1);
      const conn = mockRt.connections[0]!;
      expect(conn.url).toBe('/v1/realtime?model=lfm2.5-audio-1.5b-realtime');
      expect(conn.headers.authorization).toBe('Bearer rt-secret-bearer-pa317');

      // Verify session.update payload (passive transcription, turn_detection: null, language: 'en')
      expect(conn.received[0]).toEqual({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: {
            input: {
              turn_detection: null,
              transcription: {
                model: 'lfm2.5-audio-1.5b-realtime',
                language: 'en',
              },
            },
          },
        },
      });
      expect(client.messages.find((m) => m.type === 'info')).toEqual({
        type: 'info',
        mode: 'openai_realtime',
        model: 'lfm2.5-audio-1.5b-realtime',
        hasPunctuation: true,
        supportsTurnDetection: false,
      });

      // Wait >2 commit intervals with NO audio: zero commits should be sent!
      await sleep(220);
      expect(conn.received.filter((m) => m.type === 'input_audio_buffer.commit')).toHaveLength(0);

      // Send chunk 1 -> appended as base64, committed once by periodic timer
      client.sendAudio(SECRET_PCM_1);
      await waitFor(() =>
        client.messages.some((m) => m.type === 'commit' && m.text === SECRET_COMMIT_1),
      );
      await waitFor(() =>
        client.messages.some((m) => m.type === 'warning' && m.message === 'minor upstream hiccup'),
      );

      expect(conn.received).toContainEqual({
        type: 'input_audio_buffer.append',
        audio: SECRET_PCM_1.toString('base64'),
      });
      expect(client.messages).toContainEqual({
        type: 'partial',
        text: SECRET_PARTIAL,
      });

      // Wait >2 more commit intervals with NO new audio -> still only 1 commit total!
      await sleep(220);
      expect(conn.received.filter((m) => m.type === 'input_audio_buffer.commit')).toHaveLength(1);

      // Send chunk 2 and immediately send `{ type: 'stop' }` -> clean stop triggers commit #2 and flushes
      client.sendAudio(SECRET_PCM_2);
      client.sendStop();

      const closeEv = await client.closed;
      expect(closeEv.code).toBe(1000);
      expect(conn.received.filter((m) => m.type === 'input_audio_buffer.commit')).toHaveLength(2);
      expect(client.messages).toContainEqual({
        type: 'commit',
        text: SECRET_COMMIT_2,
      });
      expect(client.messages).toContainEqual({
        type: 'final',
        text: '',
      });

      // Zero audio, base64 audio, transcript text, or bearer key in server logs!
      expect(logs).not.toContain(SECRET_PCM_1.toString('utf8'));
      expect(logs).not.toContain(SECRET_PCM_1.toString('base64'));
      expect(logs).not.toContain(SECRET_PCM_2.toString('base64'));
      expect(logs).not.toContain(SECRET_PARTIAL);
      expect(logs).not.toContain(SECRET_COMMIT_1);
      expect(logs).not.toContain(SECRET_COMMIT_2);
      expect(logs).not.toContain('rt-secret-bearer-pa317');
    } finally {
      await mockRt.close();
    }
  });

  it('rejects non-pipeline model session.update errors cleanly with warning + UPSTREAM_ERROR close code', async () => {
    const mockRt = await startMockRealtimeServer((ws) => {
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', () => {
        ws.send(
          JSON.stringify({
            type: 'error',
            error: { message: 'Model is not a pipeline model' },
          }),
        );
      });
    });

    try {
      seedRealtimeModel({
        baseUrl: mockRt.baseUrl,
        modelId: 'whisper-large-v3-turbo',
      });

      const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      const closeEv = await client.closed;
      expect(closeEv.code).toBe(VoiceStreamCloseCode.UPSTREAM_ERROR);
      expect(client.messages).toContainEqual({
        type: 'warning',
        message: 'Model is not a pipeline model',
      });
    } finally {
      await mockRt.close();
    }
  });

  it('does not send an empty commit on stop when no audio is pending, and closes upstream on abrupt disconnect', async () => {
    const mockRt = await startMockRealtimeServer((ws, recorded) => {
      ws.send(JSON.stringify({ type: 'session.created' }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        recorded.received.push(msg);
        if (msg.type === 'session.update') {
          ws.send(JSON.stringify({ type: 'session.updated' }));
        }
      });
    });

    try {
      seedRealtimeModel({
        baseUrl: mockRt.baseUrl,
        modelId: 'lfm2.5-audio-1.5b-realtime',
        apiKey: null,
      });

      // Clean stop with no audio
      const c1 = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => c1.messages.some((m) => m.type === 'info'));
      expect(mockRt.connections[0]!.headers.authorization).toBeUndefined();
      c1.sendStop();
      expect((await c1.closed).code).toBe(1000);
      expect(
        mockRt.connections[0]!.received.filter((m) => m.type === 'input_audio_buffer.commit'),
      ).toHaveLength(0);
      expect(c1.messages).toContainEqual({ type: 'final', text: '' });

      // Abrupt disconnect closes upstream socket promptly
      const c2 = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => c2.messages.some((m) => m.type === 'info'));
      c2.ws.terminate();
      await waitFor(() => mockRt.connections[1]!.closed === true);
    } finally {
      await mockRt.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Auth refusals, Hub pah_ allowed, batch rejection, and safety bounds
// ---------------------------------------------------------------------------

describe('PA-317: GET /api/voice/stream — auth, Hub pah_, batch rejection, and safety bounds', () => {
  let t: TestApp;
  let wsBaseUrl: string;

  beforeEach(async () => {
    t = await createTestApp(
      { POCKETAGENT_EXTENSION_ID: 'abcdefghijklmnopabcdefghijklmnop' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        voiceStreamOptions: {
          idleTimeoutMs: 150,
          maxSessionDurationMs: 5_000,
        },
      },
    );
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    wsBaseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await t.cleanup();
  });

  it('refuses unauthenticated, pam_, phm_, pax_, master bearer, bad origin, and in-process MCP principals', async () => {
    // Unauthenticated -> 401
    await expect(openVoiceStream(wsBaseUrl, 'target=note', {})).rejects.toThrow('HTTP 401');

    // Minted pam_ MCP token -> 401
    const mcpRes = await t.app.inject({
      method: 'POST',
      url: '/api/mcp/tokens',
      headers: authHeaders(t.cookie),
      payload: { label: 'pa317-mcp', scopes: ['read', 'sessions', 'planner', 'admin'] },
    });
    expect(mcpRes.statusCode).toBe(201);
    const pamToken = (mcpRes.json() as { token: string }).token;
    await expect(
      openVoiceStream(wsBaseUrl, 'target=note', { authorization: `Bearer ${pamToken}` }),
    ).rejects.toThrow('HTTP 401');

    // phm_ Hub MCP token -> 401
    await expect(
      openVoiceStream(wsBaseUrl, 'target=note', {
        authorization: 'Bearer phm_0123456789abcdef0123456789abcdef',
      }),
    ).rejects.toThrow('HTTP 401');

    // pax_ Page Watch extension token -> 401
    const pairCode = t.context.pageWatchTokens.createPairingCode('pa317-ext');
    const exchange = await t.app.inject({
      method: 'POST',
      url: '/api/page-watch/pair/exchange',
      headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
      payload: { code: pairCode.code },
    });
    expect(exchange.statusCode).toBe(201);
    const paxToken = (exchange.json() as { token: string }).token;
    expect(paxToken.startsWith('pax_')).toBe(true);
    await expect(
      openVoiceStream(wsBaseUrl, 'target=note', { authorization: `Bearer ${paxToken}` }),
    ).rejects.toThrow('HTTP 401');

    // Master token as Bearer -> 401
    await expect(
      openVoiceStream(wsBaseUrl, 'target=note', { authorization: `Bearer ${TEST_TOKEN}` }),
    ).rejects.toThrow('HTTP 401');

    // Disallowed cross-site Origin with valid cookie -> 403
    await expect(
      openVoiceStream(wsBaseUrl, 'target=note', {
        cookie: t.cookie,
        origin: 'https://evil.example.com',
      }),
    ).rejects.toThrow('HTTP 403');

    // In-process MCP principal via InternalApiClient -> 403
    const internalApi = (t.context.mcpServer as unknown as {
      opts: { deps: { api: { request: (...args: any[]) => Promise<{ status: number; body: any }> } } };
    }).opts.deps.api;
    const mcpInternal = await internalApi.request(
      { id: 'mcp-1', label: 'test-mcp', scopes: new Set(['read', 'sessions', 'planner', 'admin']) },
      'GET',
      '/api/voice/stream?target=note',
    );
    expect(mcpInternal.status).toBe(403);
  });

  it('allows a bound Hub pah_ credential to stream end-to-end', async () => {
    const mockGrpc = await startMockLiveSttGrpcServer((call) => {
      call.on('data', (req: any) => {
        if (req.config) {
          call.write({
            ready: {
              model: 'realtime_eou_120m-v1',
              supports_turn_detection: true,
              has_punctuation: false,
            },
          });
        } else if (req.audio) {
          call.write({ delta: { text: ' via hub' } });
        }
      });
      call.on('end', () => {
        call.write({ final: { text: '' } });
        call.end();
      });
    });

    try {
      const providerId = crypto.randomUUID();
      const modelRowId = crypto.randomUUID();
      insertPlannerProvider(t.db, {
        id: providerId,
        label: 'Hub Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8000',
        grpcUrl: mockGrpc.address,
        endpoints: ['openai'],
        secretCiphertext: null,
        allowUnattended: false,
        sortOrder: 1,
        createdAt: Date.now(),
      });
      insertPlannerModel(t.db, {
        id: modelRowId,
        providerId,
        modelId: 'realtime_eou_120m-v1',
        label: 'Parakeet EOU',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sttHasEou: true,
        sttHasPunctuation: false,
        sttMultilingual: false,
        sortOrder: 1,
        createdAt: Date.now(),
      });
      writePlannerNoteDictationSttModelId(t.db, modelRowId);

      // Bind a Hub to obtain a real scoped `pah_` credential
      const bindRes = await t.app.inject({
        method: 'POST',
        url: '/api/auth/hub-bind',
        payload: { token: TEST_TOKEN, label: 'pa317-hub' },
      });
      expect(bindRes.statusCode).toBe(200);
      const pahToken = (bindRes.json() as { token: string }).token;
      expect(pahToken.startsWith('pah_')).toBe(true);

      const client = await openVoiceStream(wsBaseUrl, 'target=note', {
        authorization: `Bearer ${pahToken}`,
      });
      await waitFor(() => client.messages.some((m) => m.type === 'info'));
      client.sendAudio(Buffer.alloc(320));
      await waitFor(() => client.messages.some((m) => m.type === 'delta'));
      expect(client.messages).toContainEqual({ type: 'delta', text: ' via hub' });

      client.sendStop();
      expect((await client.closed).code).toBe(1000);
    } finally {
      await mockGrpc.close();
    }
  });

  it('rejects unconfigured STT with NOT_CONFIGURED (4404) and batch models with BATCH_ONLY (4415)', async () => {
    // 1. Nothing configured -> 4404
    const unconfigured = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
    const unconfiguredClose = await unconfigured.closed;
    expect(unconfiguredClose.code).toBe(VoiceStreamCloseCode.NOT_CONFIGURED);
    expect(unconfigured.messages.some((m) => m.type === 'warning')).toBe(true);

    // 2. Batch-only catalog model -> 4415
    const providerId = crypto.randomUUID();
    const batchModelRowId = crypto.randomUUID();
    insertPlannerProvider(t.db, {
      id: providerId,
      label: 'Batch Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://127.0.0.1:8000',
      endpoints: ['openai'],
      secretCiphertext: null,
      allowUnattended: false,
      sortOrder: 1,
      createdAt: Date.now(),
    });
    insertPlannerModel(t.db, {
      id: batchModelRowId,
      providerId,
      modelId: 'whisper-large-v3-turbo-q8_0',
      label: 'Whisper Turbo',
      supportsEffort: false,
      defaultEffort: null,
      capabilities: ['stt'],
      sttStreamingMode: 'batch',
      sortOrder: 1,
      createdAt: Date.now(),
    });
    writePlannerNoteDictationSttModelId(t.db, batchModelRowId);

    const batchClient = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
    const batchClose = await batchClient.closed;
    expect(batchClose.code).toBe(VoiceStreamCloseCode.BATCH_ONLY);
    expect(batchClose.reason).toContain('/api/voice/transcribe');
    expect(batchClient.messages).toContainEqual({
      type: 'warning',
      message: expect.stringContaining('POST /api/voice/transcribe'),
    });
  });

  it('enforces max binary frame size (64 KB) and per-connection idle timeout', async () => {
    const mockGrpc = await startMockLiveSttGrpcServer((call) => {
      call.on('data', (req: any) => {
        if (req.config) {
          call.write({
            ready: {
              model: 'realtime_eou_120m-v1',
              supports_turn_detection: true,
              has_punctuation: false,
            },
          });
        }
      });
    });

    try {
      const providerId = crypto.randomUUID();
      const modelRowId = crypto.randomUUID();
      insertPlannerProvider(t.db, {
        id: providerId,
        label: 'Bounded Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8000',
        grpcUrl: mockGrpc.address,
        endpoints: ['openai'],
        secretCiphertext: null,
        allowUnattended: false,
        sortOrder: 1,
        createdAt: Date.now(),
      });
      insertPlannerModel(t.db, {
        id: modelRowId,
        providerId,
        modelId: 'realtime_eou_120m-v1',
        label: 'Parakeet EOU',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sortOrder: 1,
        createdAt: Date.now(),
      });
      writePlannerNoteDictationSttModelId(t.db, modelRowId);

      // Oversized binary frame (> 64 KB) -> BAD_REQUEST (4400) & cancels gRPC
      const oversizeClient = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => oversizeClient.messages.some((m) => m.type === 'info'));
      oversizeClient.sendAudio(Buffer.alloc(VOICE_STREAM_MAX_FRAME_BYTES + 2));
      const oversizeClose = await oversizeClient.closed;
      expect(oversizeClose.code).toBe(VoiceStreamCloseCode.BAD_REQUEST);
      await waitFor(() => mockGrpc.calls[0]!.cancelled === true);

      // Idle timeout (configured at 150 ms in beforeEach) -> IDLE_TIMEOUT (4408) & cancels gRPC
      const idleClient = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => idleClient.messages.some((m) => m.type === 'info'));
      const idleClose = await idleClient.closed;
      expect(idleClose.code).toBe(VoiceStreamCloseCode.IDLE_TIMEOUT);
      await waitFor(() => mockGrpc.calls[1]!.cancelled === true);
    } finally {
      await mockGrpc.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. gRPC TLS credential selection & insecure non-local API key refusal
// ---------------------------------------------------------------------------

describe('PA-317: live-stt gRPC TLS transport and insecure API key guard', () => {
  afterEach(() => {
    clearDiscoveredLiveSttGrpcPort();
  });

  it('selects TLS credentials for https:// baseUrl and grpcs:// grpcUrl (stripping scheme) and plaintext for bare host:port and grpc://', async () => {
    const mockGrpc = await startMockLiveSttGrpcServer((call, recorded) => {
      call.on('data', (req: any) => {
        if (req.config) {
          recorded.config = req.config;
          call.write({
            ready: {
              model: 'realtime_eou_120m-v1',
              supports_turn_detection: true,
              has_punctuation: false,
            },
          });
        }
      });
      call.on('end', () => {
        call.write({ final: { text: '' } });
        call.end();
      });
    });

    const recordedCreds: Array<{ useTls: boolean; dialAddress: string }> = [];
    const t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        voiceStreamOptions: {
          // Spy on `(useTls, dialAddress)` while returning insecure creds so the
          // local plaintext mock server completes the RPC cleanly.
          createGrpcChannelCredentials: (useTls, dialAddress) => {
            recordedCreds.push({ useTls, dialAddress });
            return grpc.credentials.createInsecure();
          },
        },
      },
    );

    try {
      await t.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBaseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
      const mockPort = Number(mockGrpc.address.split(':')[1]);

      const seedProviderModel = (opts: {
        baseUrl: string;
        grpcUrl: string | null;
        apiKey: string | null;
        discoveredPort?: number;
      }) => {
        const providerId = crypto.randomUUID();
        const modelRowId = crypto.randomUUID();
        insertPlannerProvider(t.db, {
          id: providerId,
          label: 'TLS Check Live-STT',
          kind: 'live-stt',
          baseUrl: opts.baseUrl,
          grpcUrl: opts.grpcUrl,
          endpoints: ['openai'],
          secretCiphertext: opts.apiKey ? encryptSecret(opts.apiKey, ENC_KEY_BUF) : null,
          allowUnattended: false,
          sortOrder: 1,
          createdAt: Date.now(),
        });
        insertPlannerModel(t.db, {
          id: modelRowId,
          providerId,
          modelId: 'realtime_eou_120m-v1',
          label: 'Parakeet EOU',
          supportsEffort: false,
          defaultEffort: null,
          capabilities: ['stt'],
          sttStreamingMode: 'live_stt_grpc',
          sortOrder: 1,
          createdAt: Date.now(),
        });
        if (opts.discoveredPort !== undefined) {
          recordDiscoveredLiveSttGrpcPort(providerId, opts.discoveredPort);
        }
        writePlannerNoteDictationSttModelId(t.db, modelRowId);
        return { providerId, modelRowId };
      };

      // Case 1: https:// baseUrl with blank grpcUrl -> TLS=true, bare host:port dialAddress
      seedProviderModel({
        baseUrl: 'https://127.0.0.1:8443',
        grpcUrl: null,
        apiKey: 'https-derived-key',
        discoveredPort: mockPort,
      });
      const resolvedHttps = resolveNoteDictationSttTarget(t.db, ENC_KEY_BUF);
      expect(resolvedHttps?.grpcTarget).toBe(`127.0.0.1:${mockPort}`);
      expect(resolvedHttps?.grpcUseTls).toBe(true);

      const c1 = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => c1.messages.some((m) => m.type === 'info'));
      c1.sendStop();
      expect((await c1.closed).code).toBe(1000);
      expect(recordedCreds[0]).toEqual({ useTls: true, dialAddress: `127.0.0.1:${mockPort}` });
      expect(mockGrpc.calls[0]!.metadata.authorization).toBe('https-derived-key');

      // Case 2: http:// baseUrl with explicit grpcs:// grpcUrl -> TLS=true, scheme stripped before dialing
      seedProviderModel({
        baseUrl: 'http://127.0.0.1:8000',
        grpcUrl: `grpcs://127.0.0.1:${mockPort}`,
        apiKey: 'grpcs-explicit-key',
      });
      const resolvedGrpcs = resolveNoteDictationSttTarget(t.db, ENC_KEY_BUF);
      expect(resolvedGrpcs?.grpcTarget).toBe(`127.0.0.1:${mockPort}`);
      expect(resolvedGrpcs?.grpcUseTls).toBe(true);

      const c2 = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => c2.messages.some((m) => m.type === 'info'));
      c2.sendStop();
      expect((await c2.closed).code).toBe(1000);
      expect(recordedCreds[1]).toEqual({ useTls: true, dialAddress: `127.0.0.1:${mockPort}` });
      expect(mockGrpc.calls[1]!.metadata.authorization).toBe('grpcs-explicit-key');

      // Case 3: https:// baseUrl with explicit grpc:// loopback override -> TLS=false, API key still sent on loopback
      seedProviderModel({
        baseUrl: 'https://stt.example.com',
        grpcUrl: `grpc://127.0.0.1:${mockPort}`,
        apiKey: 'loopback-plaintext-key',
      });
      const c3 = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => c3.messages.some((m) => m.type === 'info'));
      c3.sendStop();
      expect((await c3.closed).code).toBe(1000);
      expect(recordedCreds[2]).toEqual({ useTls: false, dialAddress: `127.0.0.1:${mockPort}` });
      expect(mockGrpc.calls[2]!.metadata.authorization).toBe('loopback-plaintext-key');

      // Case 4: http:// baseUrl with bare host:port -> TLS=false, API key still sent on loopback
      seedProviderModel({
        baseUrl: 'http://127.0.0.1:8000',
        grpcUrl: `127.0.0.1:${mockPort}`,
        apiKey: 'bare-loopback-key',
      });
      const c4 = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      await waitFor(() => c4.messages.some((m) => m.type === 'info'));
      c4.sendStop();
      expect((await c4.closed).code).toBe(1000);
      expect(recordedCreds[3]).toEqual({ useTls: false, dialAddress: `127.0.0.1:${mockPort}` });
      expect(mockGrpc.calls[3]!.metadata.authorization).toBe('bare-loopback-key');
    } finally {
      await t.cleanup();
      await mockGrpc.close();
    }
  });

  it('uses real grpc.credentials.createSsl() on grpcs:// so plaintext servers never receive cleartext audio or API key', async () => {
    const mockPlaintextGrpc = await startMockLiveSttGrpcServer((call) => {
      call.on('data', () => {
        call.write({ ready: { model: 'realtime_eou_120m-v1' } });
      });
    });

    const t = await createTestApp({ POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 });
    try {
      await t.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBaseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

      const providerId = crypto.randomUUID();
      const modelRowId = crypto.randomUUID();
      insertPlannerProvider(t.db, {
        id: providerId,
        label: 'Real TLS Live-STT',
        kind: 'live-stt',
        baseUrl: 'http://127.0.0.1:8000',
        grpcUrl: `grpcs://${mockPlaintextGrpc.address}`,
        endpoints: ['openai'],
        secretCiphertext: encryptSecret('never-plaintext-secret', ENC_KEY_BUF),
        allowUnattended: false,
        sortOrder: 1,
        createdAt: Date.now(),
      });
      insertPlannerModel(t.db, {
        id: modelRowId,
        providerId,
        modelId: 'realtime_eou_120m-v1',
        label: 'Parakeet EOU',
        supportsEffort: false,
        defaultEffort: null,
        capabilities: ['stt'],
        sttStreamingMode: 'live_stt_grpc',
        sortOrder: 1,
        createdAt: Date.now(),
      });
      writePlannerNoteDictationSttModelId(t.db, modelRowId);

      // No credential mock: real createSsl() attempts TLS handshake against plaintext mock -> fails TLS handshake,
      // and the plaintext server never sees a Transcribe RPC or authorization metadata.
      const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
      const closeEv = await client.closed;
      expect([VoiceStreamCloseCode.UNAVAILABLE, VoiceStreamCloseCode.UPSTREAM_ERROR]).toContain(
        closeEv.code,
      );
      expect(client.messages.some((m) => m.type === 'warning')).toBe(true);
      expect(mockPlaintextGrpc.calls).toHaveLength(0);
    } finally {
      await t.cleanup();
      await mockPlaintextGrpc.close();
    }
  });

  it('refuses to send API key over insecure gRPC to non-local targets with warning + close, while permitting loopback and RFC1918/private/local targets', async () => {
    const SECRET_API_KEY = 'super-secret-remote-grpc-key-pa317';
    let logs = '';
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logs += chunk.toString('utf8');
        cb();
      },
    });
    const dialedTargets: Array<{ useTls: boolean; dialAddress: string }> = [];

    const t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: ENC_KEY_B64 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      {
        voiceStreamOptions: {
          createGrpcChannelCredentials: (useTls, dialAddress) => {
            dialedTargets.push({ useTls, dialAddress });
            return grpc.credentials.createInsecure();
          },
        },
      },
    );

    try {
      await t.app.listen({ host: '127.0.0.1', port: 0 });
      const wsBaseUrl = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

      const nonLocalInsecureCases: Array<{ baseUrl: string; grpcUrl: string | null }> = [
        // Plain http:// public domain derived to plaintext gRPC
        { baseUrl: 'http://stt.example.com:8000', grpcUrl: null },
        // Explicit bare host:port on public domain (even when baseUrl is https://)
        { baseUrl: 'https://stt.example.com', grpcUrl: 'stt.example.com:50051' },
        // Explicit grpc:// on public IPv4
        { baseUrl: 'http://127.0.0.1:8000', grpcUrl: 'grpc://203.0.113.10:50051' },
      ];

      for (const tc of nonLocalInsecureCases) {
        const providerId = crypto.randomUUID();
        const modelRowId = crypto.randomUUID();
        insertPlannerProvider(t.db, {
          id: providerId,
          label: 'Remote Plaintext Live-STT',
          kind: 'live-stt',
          baseUrl: tc.baseUrl,
          grpcUrl: tc.grpcUrl,
          endpoints: ['openai'],
          secretCiphertext: encryptSecret(SECRET_API_KEY, ENC_KEY_BUF),
          allowUnattended: false,
          sortOrder: 1,
          createdAt: Date.now(),
        });
        insertPlannerModel(t.db, {
          id: modelRowId,
          providerId,
          modelId: 'realtime_eou_120m-v1',
          label: 'Parakeet EOU',
          supportsEffort: false,
          defaultEffort: null,
          capabilities: ['stt'],
          sttStreamingMode: 'live_stt_grpc',
          sortOrder: 1,
          createdAt: Date.now(),
        });
        writePlannerNoteDictationSttModelId(t.db, modelRowId);

        const client = await openVoiceStream(wsBaseUrl, 'target=note', authHeaders(t.cookie));
        const closeEv = await client.closed;
        expect(closeEv.code).toBe(VoiceStreamCloseCode.UPSTREAM_ERROR);
        expect(closeEv.reason).toContain('tls required');
        expect(client.messages).toContainEqual({
          type: 'warning',
          message: expect.stringMatching(/plaintext gRPC.*non-local/i),
        });
      }

      // Zero channels were ever constructed or dialed for any non-local insecure target!
      expect(dialedTargets).toHaveLength(0);
      expect(logs).not.toContain(SECRET_API_KEY);

      // Conversely, private / local targets (RFC1918, link-local, *.local, single-label)
      // ARE permitted with an API key over plaintext gRPC (never tripped by the non-local guard).
      for (const localTarget of [
        '10.0.0.5:50051',
        '192.168.1.20:50051',
        '169.254.1.10:50051',
        'voice.local:50051',
        'live-stt:50051',
      ]) {
        const warnings: string[] = [];
        let credCalledWith: { useTls: boolean; dialAddress: string } | null = null;
        const stream = startLiveSttGrpcStream({
          grpcTarget: localTarget,
          useTls: false,
          model: 'realtime_eou_120m-v1',
          language: '',
          apiKey: SECRET_API_KEY,
          send: (msg) => {
            if (msg.type === 'warning') warnings.push(msg.message);
          },
          close: () => {},
          logger: { info() {}, warn() {}, debug() {} },
          createChannelCredentials: (useTls, dialAddress) => {
            credCalledWith = { useTls, dialAddress };
            return grpc.credentials.createInsecure();
          },
        });
        expect(credCalledWith, localTarget).toEqual({ useTls: false, dialAddress: localTarget });
        expect(warnings, localTarget).toEqual([]);
        stream.abort();
      }
    } finally {
      await t.cleanup();
    }
  });
});
