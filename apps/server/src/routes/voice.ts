import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  LIMITS,
  VoiceTranscribeRequest,
  VoiceTestSttRequest,
  VoiceTestTtsRequest,
} from '@pocketagent/protocol';
import type { Config } from '../config/index.js';
import type { Db } from '../db/index.js';
import { createLiveSttClient, LiveSttError, type TranscriptionResult } from '../voice/live-stt-client.js';
import {
  createVoiceProviderClient,
  resolveVoiceSttTarget,
  resolveVoiceTtsTarget,
} from '../voice/voice-provider-client.js';
import { getTestUtterancePcm16 } from '../voice/fixtures/test-utterance.js';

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
  fetchImpl?: typeof fetch,
) {
  if ('db' in ctx) {
    const target = resolveVoiceSttTarget(ctx.db, ctx.settingsEncKey, ctx.config);
    return target ? createVoiceProviderClient(target, fetchImpl) : null;
  }
  return ctx.liveSttUrl
    ? createVoiceProviderClient(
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
      )
    : null;
}

/**
 * Shared STT transcription core reused by `/api/voice/transcribe`,
 * `/api/sessions/:id/voice/transcribe`, `/api/planner/chats/:id/voice/transcribe`,
 * and PA-216's `POST /api/page-watch/:id/audio`.
 *
 * Resolves the assigned `voiceSttModelId` (falling back to legacy `liveSttUrl`)
 * fresh on every call so live Settings updates take effect without a restart.
 * Decoded PCM16 bytes live only in memory for the duration of the request —
 * never stored or logged.
 */
export async function transcribeVoiceAudioInput(
  ctx: VoiceTranscribeContext,
  rawBody: unknown,
  fetchImpl?: typeof fetch,
): Promise<TranscribeAudioOutcome> {
  const client = resolveTranscribeClient(ctx, fetchImpl);
  if (!client) {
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

  try {
    const result = await client.transcribe(pcm16);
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
  const { db, sessions, config, plannerChats } = app.pocket;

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

  /** PA-195 (Notes 8): Sessionless push-to-talk transcription for Quick Capture. */
  app.post('/api/voice/transcribe', transcribeAudioBody);
  app.post<{ Params: { id: string } }>('/api/sessions/:id/voice/transcribe', handleTranscribe);
  app.post<{ Params: { id: string } }>('/api/planner/chats/:id/voice/transcribe', handleTranscribe);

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
};
