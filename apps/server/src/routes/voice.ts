import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import {
  LIMITS,
  VOICE_STREAM_MAX_CONTROL_BYTES,
  VOICE_STREAM_MAX_FRAME_BYTES,
  VoiceStreamCloseCode,
  VoiceStreamQuery,
  VoiceTranscribeRequest,
  VoiceTestSttRequest,
  VoiceTestTtsRequest,
  parseVoiceStreamClientMessage,
  type VoiceStreamServerMessage,
} from '@pocketagent/protocol';
import { isOriginAllowed } from '../auth/index.js';
import type { Config } from '../config/index.js';
import type { Db } from '../db/index.js';
import { createLiveSttClient, LiveSttError, type TranscriptionResult } from '../voice/live-stt-client.js';
import {
  DEFAULT_GRPC_FINALIZE_TIMEOUT_MS,
  startLiveSttGrpcStream,
  type LiveSttGrpcStreamOptions,
  type VoiceUpstreamStream,
} from '../voice/live-stt-grpc-stream.js';
import {
  DEFAULT_REALTIME_COMMIT_INTERVAL_MS,
  DEFAULT_REALTIME_FINALIZE_TIMEOUT_MS,
  DEFAULT_REALTIME_OPEN_TIMEOUT_MS,
  startOpenAiRealtimeStream,
} from '../voice/openai-realtime-stream.js';
import {
  createVoiceProviderClient,
  resolveNoteDictationSttTarget,
  resolveStreamingSttTarget,
  resolveVoiceSttTarget,
  resolveVoiceTtsTarget,
} from '../voice/voice-provider-client.js';
import { getTestUtterancePcm16 } from '../voice/fixtures/test-utterance.js';
import { refuseDisallowedPrincipal } from './shared.js';

/** Default per-connection inactivity cap for `GET /api/voice/stream` (2 minutes). */
const DEFAULT_VOICE_STREAM_IDLE_TIMEOUT_MS = 120_000;
/** Default hard per-connection session cap for `GET /api/voice/stream` (30 minutes). */
const DEFAULT_VOICE_STREAM_MAX_SESSION_MS = 30 * 60 * 1000;
/** Default cap on concurrent open streaming STT relays per server. */
const DEFAULT_VOICE_STREAM_MAX_CONCURRENT = 16;
/** Per-second inbound WebSocket frame cap (250/s allows 10 ms chunks with 2.5x headroom). */
const VOICE_STREAM_MAX_FRAMES_PER_SECOND = 250;
/** Outbound browser WebSocket backpressure cap (1 MiB of JSON text frames). */
const VOICE_STREAM_MAX_BUFFERED_BYTES = 1024 * 1024;

export interface VoiceStreamRouteOptions {
  /** Idle inactivity timeout per connection in ms (default 120_000). */
  idleTimeoutMs?: number;
  /** Hard per-connection max session duration in ms (default 30 * 60 * 1000). */
  maxSessionDurationMs?: number;
  /** Maximum concurrent streaming STT connections (default 16). */
  maxConcurrentStreams?: number;
  /** Bounded finalize wait after client `{ type: 'stop' }` in ms (default 5_000). */
  finalizeTimeoutMs?: number;
  /** OpenAI `/v1/realtime` manual commit cadence in ms (default 1_500). */
  realtimeCommitIntervalMs?: number;
  /** OpenAI `/v1/realtime` handshake timeout in ms (default 10_000). */
  realtimeOpenTimeoutMs?: number;
  /** Optional gRPC channel-credentials factory override for unit tests. */
  createGrpcChannelCredentials?: LiveSttGrpcStreamOptions['createChannelCredentials'];
}

function rawDataToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function voiceStreamPrincipalKind(request: FastifyRequest): 'hub' | 'session' {
  return request.hubPrincipal ? 'hub' : 'session';
}

export type TranscribeAudioOutcome =
  | { ok: true; result: TranscriptionResult; pcmBytes: number; durationMs: number }
  | { ok: false; statusCode: number; code: string; message: string };

export type VoiceTranscribeContext =
  | {
      db: Db;
      settingsEncKey?: Buffer;
      config?: Pick<Config, 'liveSttUrl' | 'liveSttModel'>;
    }
  | Pick<Config, 'liveSttUrl' | 'liveSttModel'>;

function resolveTranscribeClient(
  ctx: VoiceTranscribeContext,
  targetKind: 'note' | 'voice',
  fetchImpl?: typeof fetch,
): { client: ReturnType<typeof createVoiceProviderClient>; defaultLanguage: string } | null {
  if ('db' in ctx) {
    if (targetKind === 'note') {
      const target = resolveNoteDictationSttTarget(ctx.db, ctx.settingsEncKey, {
        ...(ctx.config ? { legacyConfig: ctx.config } : {}),
      });
      return target
        ? { client: createVoiceProviderClient(target, fetchImpl), defaultLanguage: target.language }
        : null;
    }
    const target = resolveVoiceSttTarget(ctx.db, ctx.settingsEncKey, ctx.config);
    return target
      ? { client: createVoiceProviderClient(target, fetchImpl), defaultLanguage: '' }
      : null;
  }
  return ctx.liveSttUrl
    ? {
        client: createVoiceProviderClient(
          {
            source: 'legacy',
            providerId: null,
            providerKind: 'live-stt',
            providerLabel: null,
            modelRowId: null,
            baseUrl: ctx.liveSttUrl,
            modelId: ctx.liveSttModel ?? null,
            apiKey: null,
            keyError: null,
            sampleRateHz: null,
          },
          fetchImpl,
        ),
        defaultLanguage: '',
      }
    : null;
}

/**
 * Shared STT transcription core reused by `/api/voice/transcribe`,
 * `/api/sessions/:id/voice/transcribe`, `/api/planner/chats/:id/voice/transcribe`,
 * and PA-216's `POST /api/page-watch/:id/audio`.
 *
 * Resolves the assigned `voiceSttModelId` (or `noteDictationSttModelId` when
 * `target === 'note'`, falling back to legacy `liveSttUrl`) fresh on every call
 * so live Settings updates take effect without a restart. Decoded PCM16 bytes,
 * continuity prompts, and transcripts live only in memory for the duration of
 * the request — never stored or logged.
 */
export async function transcribeVoiceAudioInput(
  ctx: VoiceTranscribeContext,
  rawBody: unknown,
  fetchImpl?: typeof fetch,
): Promise<TranscribeAudioOutcome> {
  const rawTarget =
    rawBody && typeof rawBody === 'object' && (rawBody as { target?: unknown }).target === 'note'
      ? 'note'
      : 'voice';
  const resolved = resolveTranscribeClient(ctx, rawTarget, fetchImpl);
  if (!resolved) {
    return {
      ok: false,
      statusCode: 503,
      code: 'voice_disabled',
      message: 'Voice input is not configured on this server.',
    };
  }

  const parsed = VoiceTranscribeRequest.safeParse(rawBody);
  if (!parsed.success) {
    return {
      ok: false,
      statusCode: 400,
      code: 'bad_request',
      message: parsed.error.issues[0]?.message ?? 'Invalid body.',
    };
  }

  const pcm16 = Buffer.from(parsed.data.audio.data, 'base64');
  // Defense in depth: the schema bounds the base64 string length, check decoded bytes too.
  if (pcm16.length > LIMITS.maxVoiceAudioBytes) {
    return { ok: false, statusCode: 400, code: 'bad_request', message: 'Audio exceeds the size limit.' };
  }
  if (pcm16.length === 0) {
    return { ok: false, statusCode: 400, code: 'bad_request', message: 'Audio is empty.' };
  }

  const effectiveLanguage =
    parsed.data.language !== undefined
      ? parsed.data.language
      : parsed.data.target === 'note'
        ? resolved.defaultLanguage
        : '';
  const prompt = parsed.data.prompt?.trim() ?? '';
  const transcribeOpts =
    effectiveLanguage || prompt
      ? {
          ...(effectiveLanguage ? { language: effectiveLanguage } : {}),
          ...(prompt ? { prompt } : {}),
        }
      : undefined;

  try {
    const result = await resolved.client.transcribe(pcm16, undefined, transcribeOpts);
    return {
      ok: true,
      result,
      pcmBytes: pcm16.length,
      durationMs: parsed.data.audio.durationMs,
    };
  } catch (err) {
    if (err instanceof LiveSttError) {
      return {
        ok: false,
        statusCode: err.retryable ? 503 : 502,
        code: err.retryable ? 'voice_service_busy' : 'voice_service_error',
        message: err.message,
      };
    }
    throw err;
  }
}

/**
 * PA-20 Phase 1: push-to-talk transcription.
 * PA-81: STT and TTS model selection & diagnostic test endpoints.
 * PA-89: audio input for planner agent.
 *
 * Deliberately not gated on transport (`sessions.get` only checks the
 * session exists) — unlike the later live-listen/talk-back mode, submitting
 * a transcribed prompt has no dependency on `text_delta`/`interrupt`, so it
 * works for a terminal session exactly as well as a structured one (PA-20
 * plan D4). This route does not itself submit a prompt: it hands the
 * transcript back to the browser, which calls `PromptBox`'s existing
 * `onSend` — the same path a typed message already uses.
 */
export const voiceRoutes: FastifyPluginAsync = async (app) => {
  const { db, sessions, config, plannerChats, voiceStreamOptions } = app.pocket;

  const activeStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const teardown of [...activeStreams]) {
      teardown();
    }
    activeStreams.clear();
  });

  const transcribeAudioBody = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    // PA-85: `words`/`durationSec` are forwarded verbatim rather than judged
    // here for interactive push-to-talk / live-listen.
    const outcome = await transcribeVoiceAudioInput(
      { db, settingsEncKey: config.settingsEncKey, config },
      request.body,
    );
    if (!outcome.ok) {
      return reply.code(outcome.statusCode).send({
        error: { code: outcome.code, message: outcome.message },
      });
    }
    return reply.send({
      text: outcome.result.text,
      ...(outcome.result.words ? { words: outcome.result.words } : {}),
      ...(outcome.result.durationSec !== undefined ? { durationSec: outcome.result.durationSec } : {}),
    });
  };

  const handleTranscribe = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const sttTarget = resolveVoiceSttTarget(db, config.settingsEncKey, config);
    if (!sttTarget) {
      return reply.code(503).send({
        error: { code: 'voice_disabled', message: 'Voice input is not configured on this server.' },
      });
    }

    const rawId = request.params.id;
    const session = sessions.find(rawId);
    const plannerChat =
      !session && plannerChats
        ? plannerChats.get(rawId.startsWith('planner_') ? rawId.slice('planner_'.length) : rawId)
        : null;

    if (!session && !plannerChat) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
    }

    return transcribeAudioBody(request, reply);
  };

  /**
   * PA-195 (Notes 8) & PA-363: Sessionless push-to-talk & long-form chunk transcription.
   * Matches `VoiceAudioUpload`'s 10 MiB raw PCM16 (`MAX_VOICE_AUDIO_BASE64_CHARS`)
   * cap so multi-minute 16 kHz mono PCM16 chunks are not rejected by Fastify's
   * default 1 MiB JSON `bodyLimit` (same cap as `POST /api/page-watch/audio`).
   */
  const voiceTranscribeBodyLimit = LIMITS.maxVoiceAudioBase64Chars + 64 * 1024;
  app.post('/api/voice/transcribe', { bodyLimit: voiceTranscribeBodyLimit }, transcribeAudioBody);
  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/voice/transcribe',
    { bodyLimit: voiceTranscribeBodyLimit },
    handleTranscribe,
  );
  app.post<{ Params: { id: string } }>(
    '/api/planner/chats/:id/voice/transcribe',
    { bodyLimit: voiceTranscribeBodyLimit },
    handleTranscribe,
  );

  /**
   * PA-81: Query models available on live-stt (covers ASR and TTS).
   */
  app.get('/api/voice/models', async (_request, reply) => {
    const target =
      resolveVoiceSttTarget(db, config.settingsEncKey, config) ??
      resolveVoiceTtsTarget(db, config.settingsEncKey, config);
    if (!target) {
      return reply.code(503).send({
        error: { code: 'voice_disabled', message: 'Voice service is not configured on this server.' },
      });
    }
    const client = createVoiceProviderClient(target);
    try {
      const models = await client.listModels();
      return reply.send({ models });
    } catch (err) {
      if (err instanceof LiveSttError) {
        return reply.code(err.retryable ? 503 : 502).send({
          error: { code: err.retryable ? 'voice_service_busy' : 'voice_service_error', message: err.message },
        });
      }
      throw err;
    }
  });

  /**
   * PA-81: Test STT transcription against the assigned STT provider (or explicit URL override).
   */
  app.post('/api/voice/test-stt', async (request, reply) => {
    const parsed = VoiceTestSttRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }

    const overrideUrl = parsed.data.liveSttUrl?.trim() || '';
    const explicitModel = parsed.data.model !== undefined ? parsed.data.model.trim() : undefined;
    const pcm16 = getTestUtterancePcm16();

    const start = performance.now();
    try {
      let transcript: string;
      if (overrideUrl) {
        const client = createLiveSttClient(overrideUrl);
        const res = await client.transcribe(pcm16, explicitModel || config.liveSttModel || undefined);
        transcript = res.text;
      } else {
        const target = resolveVoiceSttTarget(db, config.settingsEncKey, config);
        if (!target) {
          return reply.code(400).send({
            error: { code: 'voice_disabled', message: 'Voice service URL is not configured.' },
          });
        }
        const client = createVoiceProviderClient(target);
        const res = await client.transcribe(
          pcm16,
          explicitModel !== undefined ? (explicitModel || null) : undefined,
        );
        transcript = res.text;
      }
      const durationMs = Math.round(performance.now() - start);
      return reply.send({ ok: true, transcript, durationMs });
    } catch (err) {
      if (err instanceof LiveSttError) {
        return reply.code(err.retryable ? 503 : 502).send({
          error: { code: err.retryable ? 'voice_service_busy' : 'voice_service_error', message: err.message },
        });
      }
      throw err;
    }
  });

  /**
   * PA-81: Test TTS speech synthesis against the assigned TTS provider (or explicit URL override).
   */
  app.post('/api/voice/test-tts', async (request, reply) => {
    const parsed = VoiceTestTtsRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }

    const overrideUrl = parsed.data.liveSttUrl?.trim() || '';
    const explicitModel = parsed.data.model !== undefined ? parsed.data.model.trim() : undefined;
    const text = parsed.data.text?.trim() || 'This is a test of the speech synthesis service in Pocket Agent.';

    const start = performance.now();
    try {
      let speech: { pcm: Buffer; sampleRateHz: number };
      if (overrideUrl) {
        const client = createLiveSttClient(overrideUrl);
        speech = await client.synthesize(text, explicitModel || config.liveSttTtsModel || undefined);
      } else {
        const target = resolveVoiceTtsTarget(db, config.settingsEncKey, config);
        if (!target) {
          return reply.code(400).send({
            error: { code: 'voice_disabled', message: 'Voice service URL is not configured.' },
          });
        }
        const client = createVoiceProviderClient(target);
        speech = await client.synthesize(
          text,
          explicitModel !== undefined ? (explicitModel || null) : undefined,
        );
      }
      const durationMs = Math.round(performance.now() - start);
      return reply.send({
        ok: true,
        audio: speech.pcm.toString('base64'),
        sampleRateHz: speech.sampleRateHz,
        durationMs,
      });
    } catch (err) {
      if (err instanceof LiveSttError) {
        return reply.code(err.retryable ? 503 : 502).send({
          error: { code: err.retryable ? 'voice_service_busy' : 'voice_service_error', message: err.message },
        });
      }
      throw err;
    }
  });

  /**
   * PA-317: Streaming STT WebSocket relay (`live-stt` gRPC `StreamingASR/Transcribe`
   * or OpenAI `/v1/realtime`).
   *
   * Security:
   * - Cookie session or bound Hub `pah_` credential ONLY. External `pam_`/`phm_`/
   *   `pan_`/`pax_` bearers and unauthenticated requests are rejected with 401 by
   *   `app.ts`'s `onRequest` hook; `preValidation` additionally refuses in-process
   *   MCP principals and disallowed Origins with 403 before WebSocket upgrade.
   * - Epic PA-315 invariant: audio bytes and transcript text are NEVER logged or
   *   persisted to disk.
   */
  app.get(
    '/api/voice/stream',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (refuseDisallowedPrincipal(request, reply, 'Voice streaming')) {
          return reply;
        }
        if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
          return reply.code(403).send({
            error: { code: 'forbidden_origin', message: 'Origin not allowed.' },
          });
        }
      },
    },
    (socket, request) => {
      const ws = socket as unknown as WebSocket;

      // Defense-in-depth re-check of principal and Origin inside the WS handler.
      if (
        request.mcpPrincipal !== undefined ||
        request.pageWatchPrincipal !== undefined ||
        (!request.authSession && !request.hubPrincipal)
      ) {
        ws.close(VoiceStreamCloseCode.FORBIDDEN, 'forbidden');
        return;
      }
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        ws.close(VoiceStreamCloseCode.FORBIDDEN, 'origin not allowed');
        return;
      }

      const sendRaw = (message: VoiceStreamServerMessage): boolean => {
        if (ws.readyState !== ws.OPEN) return false;
        if (ws.bufferedAmount > VOICE_STREAM_MAX_BUFFERED_BYTES) {
          return false;
        }
        try {
          ws.send(JSON.stringify(message));
          return true;
        } catch {
          return false;
        }
      };

      const rejectWithWarning = (code: number, reason: string, message: string): void => {
        sendRaw({ type: 'warning', message });
        ws.close(code, reason.slice(0, 120));
      };

      const parsedQuery = VoiceStreamQuery.safeParse(request.query ?? {});
      if (!parsedQuery.success) {
        rejectWithWarning(
          VoiceStreamCloseCode.BAD_REQUEST,
          'invalid query parameters',
          parsedQuery.error.issues[0]?.message ?? 'Invalid voice stream query parameters.',
        );
        return;
      }

      const maxConcurrent =
        voiceStreamOptions?.maxConcurrentStreams ?? DEFAULT_VOICE_STREAM_MAX_CONCURRENT;
      if (activeStreams.size >= maxConcurrent) {
        rejectWithWarning(
          VoiceStreamCloseCode.UNAVAILABLE,
          'too many active voice streams',
          'Too many concurrent voice streams are active on this server.',
        );
        return;
      }

      const streamTarget = parsedQuery.data.target ?? 'note';
      const resolved = resolveStreamingSttTarget(db, config.settingsEncKey, {
        target: streamTarget,
        modelIdOverride: parsedQuery.data.modelId,
        languageOverride: parsedQuery.data.language,
        legacyConfig: config,
      });

      if (!resolved.ok) {
        rejectWithWarning(
          resolved.code === 'invalid_model'
            ? VoiceStreamCloseCode.BAD_REQUEST
            : VoiceStreamCloseCode.NOT_CONFIGURED,
          resolved.code === 'invalid_model' ? 'invalid stt model' : 'stt not configured',
          resolved.message,
        );
        return;
      }

      const target = resolved.target;
      if (target.keyError) {
        rejectWithWarning(
          VoiceStreamCloseCode.UNAVAILABLE,
          'provider key unavailable',
          target.keyError,
        );
        return;
      }

      if (target.sttStreamingMode === 'batch') {
        rejectWithWarning(
          VoiceStreamCloseCode.BATCH_ONLY,
          'batch model requires POST /api/voice/transcribe',
          'The selected STT model only supports batch transcription. Use POST /api/voice/transcribe with VAD chunking instead.',
        );
        return;
      }

      const mode = target.sttStreamingMode;
      if (mode === 'live_stt_grpc' && !target.grpcTarget) {
        rejectWithWarning(
          VoiceStreamCloseCode.NOT_CONFIGURED,
          'missing grpc target',
          'Could not derive a live-stt gRPC address for the selected provider.',
        );
        return;
      }

      const idleTimeoutMs =
        voiceStreamOptions?.idleTimeoutMs ?? DEFAULT_VOICE_STREAM_IDLE_TIMEOUT_MS;
      const maxSessionDurationMs =
        voiceStreamOptions?.maxSessionDurationMs ?? DEFAULT_VOICE_STREAM_MAX_SESSION_MS;

      const openedAt = Date.now();
      const principal = voiceStreamPrincipalKind(request);
      let cleanedUp = false;
      let stopRequested = false;
      let upstream: VoiceUpstreamStream | null = null;
      let idleTimer: NodeJS.Timeout | null = null;
      let maxDurationTimer: NodeJS.Timeout | null = null;
      let frameWindowStart = openedAt;
      let frameCount = 0;

      const clearSafetyTimers = (): void => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (maxDurationTimer !== null) {
          clearTimeout(maxDurationTimer);
          maxDurationTimer = null;
        }
      };

      const cleanup = (abortUpstream: boolean): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearSafetyTimers();
        activeStreams.delete(forceTeardown);
        if (abortUpstream) {
          upstream?.abort();
        }
        request.log.info(
          {
            target: streamTarget,
            mode,
            principal,
            durationMs: Date.now() - openedAt,
            stopRequested,
          },
          'voice stream closed',
        );
      };

      const closeBrowserWs = (code: number, reason: string, abortUpstream = false): void => {
        cleanup(abortUpstream);
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          ws.close(code, reason.slice(0, 120));
        }
      };

      const forceTeardown = (): void => {
        cleanup(true);
        try {
          ws.terminate();
        } catch {
          // Socket already closed.
        }
      };

      const resetIdleTimer = (): void => {
        if (cleanedUp || idleTimeoutMs <= 0) return;
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (cleanedUp) return;
          sendRaw({ type: 'warning', message: 'Voice stream closed due to inactivity.' });
          closeBrowserWs(VoiceStreamCloseCode.IDLE_TIMEOUT, 'idle timeout', true);
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };

      const send = (message: VoiceStreamServerMessage): void => {
        if (cleanedUp) return;
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > VOICE_STREAM_MAX_BUFFERED_BYTES) {
          request.log.warn(
            { target: streamTarget, mode, buffered: ws.bufferedAmount },
            'voice stream backpressure, closing',
          );
          closeBrowserWs(VoiceStreamCloseCode.UNAVAILABLE, 'backpressure', true);
          return;
        }
        resetIdleTimer();
        try {
          ws.send(JSON.stringify(message));
        } catch {
          closeBrowserWs(VoiceStreamCloseCode.UPSTREAM_ERROR, 'send failed', true);
        }
      };

      activeStreams.add(forceTeardown);
      resetIdleTimer();

      if (maxSessionDurationMs > 0) {
        maxDurationTimer = setTimeout(() => {
          if (cleanedUp) return;
          sendRaw({
            type: 'warning',
            message: 'Maximum voice stream session duration reached.',
          });
          closeBrowserWs(VoiceStreamCloseCode.SESSION_LIMIT, 'max session duration', true);
        }, maxSessionDurationMs);
        maxDurationTimer.unref?.();
      }

      request.log.info(
        {
          target: streamTarget,
          mode,
          principal,
          hasApiKey: Boolean(target.apiKey),
          ...(mode === 'live_stt_grpc' ? { grpcUseTls: target.grpcUseTls } : {}),
        },
        'voice stream opened',
      );

      if (mode === 'live_stt_grpc') {
        upstream = startLiveSttGrpcStream({
          grpcTarget: target.grpcTarget!,
          useTls: target.grpcUseTls,
          model: target.modelId,
          language: target.language,
          apiKey: target.apiKey,
          send,
          close: (code, reason) => closeBrowserWs(code, reason, false),
          logger: request.log,
          finalizeTimeoutMs:
            voiceStreamOptions?.finalizeTimeoutMs ?? DEFAULT_GRPC_FINALIZE_TIMEOUT_MS,
          ...(voiceStreamOptions?.createGrpcChannelCredentials
            ? { createChannelCredentials: voiceStreamOptions.createGrpcChannelCredentials }
            : {}),
        });
      } else {
        upstream = startOpenAiRealtimeStream({
          baseUrl: target.baseUrl,
          model: target.modelId ?? '',
          language: target.language,
          apiKey: target.apiKey,
          hasPunctuation: target.capabilities.hasPunctuation,
          send,
          close: (code, reason) => closeBrowserWs(code, reason, false),
          logger: request.log,
          commitIntervalMs:
            voiceStreamOptions?.realtimeCommitIntervalMs ?? DEFAULT_REALTIME_COMMIT_INTERVAL_MS,
          openTimeoutMs:
            voiceStreamOptions?.realtimeOpenTimeoutMs ?? DEFAULT_REALTIME_OPEN_TIMEOUT_MS,
          finalizeTimeoutMs:
            voiceStreamOptions?.finalizeTimeoutMs ?? DEFAULT_REALTIME_FINALIZE_TIMEOUT_MS,
        });
      }

      ws.on('message', (raw: RawData, isBinary: boolean) => {
        if (cleanedUp || stopRequested) return;

        const now = Date.now();
        if (now - frameWindowStart >= 1000) {
          frameWindowStart = now;
          frameCount = 0;
        }
        if (++frameCount > VOICE_STREAM_MAX_FRAMES_PER_SECOND) {
          sendRaw({ type: 'warning', message: 'Voice stream frame rate limit exceeded.' });
          closeBrowserWs(VoiceStreamCloseCode.RATE_LIMITED, 'rate limited', true);
          return;
        }

        const buf = rawDataToBuffer(raw);

        if (isBinary) {
          if (buf.byteLength > VOICE_STREAM_MAX_FRAME_BYTES) {
            sendRaw({
              type: 'warning',
              message: `Audio frame exceeds maximum size (${VOICE_STREAM_MAX_FRAME_BYTES} bytes).`,
            });
            closeBrowserWs(VoiceStreamCloseCode.BAD_REQUEST, 'audio frame too large', true);
            return;
          }
          if (buf.byteLength === 0) return;
          resetIdleTimer();
          upstream?.pushAudio(buf);
          return;
        }

        if (buf.byteLength > VOICE_STREAM_MAX_CONTROL_BYTES) {
          sendRaw({
            type: 'warning',
            message: 'Control message exceeds maximum size.',
          });
          closeBrowserWs(VoiceStreamCloseCode.BAD_REQUEST, 'control message too large', true);
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(buf.toString('utf8'));
        } catch {
          send({ type: 'warning', message: 'Malformed JSON control message.' });
          return;
        }

        const control = parseVoiceStreamClientMessage(parsed);
        if (!control) {
          send({ type: 'warning', message: 'Unsupported control message.' });
          return;
        }

        if (control.type === 'stop') {
          stopRequested = true;
          resetIdleTimer();
          upstream?.stop();
        }
      });

      ws.on('close', () => {
        // Abrupt disconnect before clean upstream finish cancels gRPC / closes
        // upstream WS immediately so live-stt frees its worker slot.
        cleanup(true);
      });

      ws.on('error', () => {
        cleanup(true);
      });
    },
  );
};
