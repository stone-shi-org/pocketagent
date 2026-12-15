import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  AUTH_COOKIE_NAME,
  CreatePageWatchPairingCodeRequest,
  CreatePageWatchPresetRequest,
  CreatePageWatchRequest,
  ExchangePageWatchPairingCodeRequest,
  LIMITS,
  ManualPageWatchQuestionRequest,
  PageDelta,
  PageWatchAudioUploadRequest,
  PinPageWatchQuestionRequest,
  UpdatePageWatchPresetRequest,
  judgeUtterance,
  type CreatePageWatchPairingCodeResponse,
  type CreatePageWatchResponse,
  type ExchangePageWatchPairingCodeResponse,
  type ManualPageWatchQuestionResponse,
  type PageWatchAudioUploadResponse,
  type PageWatchConfigResponse,
  type PageWatchListResponse,
  type PageWatchPresetListResponse,
  type PageWatchPresetResponse,
  type PageWatchQuestionActionResponse,
  type PageWatchQuestionListResponse,
  type PageWatchTokenListResponse,
  type PostPageWatchDeltaResponse,
} from '@pocketagent/protocol';
import { resolveSpeakerForSource } from '../page-watch/fence.js';
import {
  createGlobalPreset,
  deleteGlobalPreset,
  listPresetDetailsForWorkspace,
  updateGlobalPreset,
} from '../page-watch/presets.js';
import { PageWatchError } from '../page-watch/service.js';
import { SkillRegistryError } from '../planner/skills.js';
import { auditConfigChange } from './shared.js';
import { transcribeVoiceAudioInput } from './voice.js';

/**
 * PA-215 (Page Watch Phase 1):
 *
 * 1. Settings management routes under `/api/auth/page-watch/*` (behind the
 *    normal browser-session auth gate; `pax_` tokens are 401 here):
 *    - `GET /api/auth/page-watch/tokens` — list paired extensions (prefix only, no reveal)
 *    - `POST /api/auth/page-watch/pair-code` — create short one-time pairing code (cookie session ONLY)
 *    - `DELETE /api/auth/page-watch/tokens/:id` — immediate revocation
 *
 * 2. Extension runtime routes under `/api/page-watch/*` (guarded by `app.ts` to
 *    accept ONLY the pinned `chrome-extension://<POCKETAGENT_EXTENSION_ID>`
 *    Origin and a `pax_` bearer token — except `pair/exchange`, which redeems a
 *    one-time pairing code under the same pinned Origin gate + rate limit):
 *    - `POST /api/page-watch/pair/exchange`
 *    - `GET /api/page-watch/config`
 *    - `GET /api/page-watch/watches`
 *    - `POST /api/page-watch/watches`
 *    - `GET /api/page-watch/watches/:id`
 *    - `POST /api/page-watch/watches/:id/deltas`
 *    - `POST /api/page-watch/watches/:id/stop`
 */
export const pageWatchRoutes: FastifyPluginAsync = async (app) => {
  const { auth, config, pageWatchTokens, pageWatch, plannerWorkspaces, skills } = app.pocket;

  // ---- Settings management routes (cookie session) -------------------------

  app.get('/api/auth/page-watch/tokens', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot manage Page Watch extension tokens.' },
      });
    }
    const body: PageWatchTokenListResponse = {
      tokens: pageWatchTokens.list(),
      extensionId: config.extensionId ?? null,
    };
    return reply.send(body);
  });

  app.post('/api/auth/page-watch/pair-code', async (request, reply) => {
    // PA-215 invariant: `pax_` tokens may be minted ONLY by a real cookie session
    // (never by a Hub credential, an MCP token, or an existing `pax_` token).
    const cookieSession =
      request.authSession ?? auth.validateSession(request.cookies[AUTH_COOKIE_NAME]);
    if (!cookieSession || request.hubPrincipal || request.mcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message: 'Page Watch pairing codes can only be created from an authenticated browser session.',
        },
      });
    }

    const parsed = CreatePageWatchPairingCodeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'A label is required.' },
      });
    }

    const pairing = pageWatchTokens.createPairingCode(parsed.data.label);
    auditConfigChange(request, 'page watch pairing code created', {
      label: pairing.label,
      expiresAt: pairing.expiresAt,
    });
    const body: CreatePageWatchPairingCodeResponse = {
      code: pairing.code,
      label: pairing.label,
      expiresAt: pairing.expiresAt,
    };
    return reply.code(201).send(body);
  });

  app.delete<{ Params: { id: string } }>('/api/auth/page-watch/tokens/:id', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot revoke Page Watch extension tokens.' },
      });
    }
    const removed = pageWatchTokens.revoke(request.params.id);
    if (!removed) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'No such Page Watch extension token.' },
      });
    }
    auditConfigChange(request, 'page watch extension token revoked', {
      extensionTokenId: request.params.id,
    });
    return reply.code(204).send();
  });

  // ---- Settings preset management routes (cookie / operator auth; never pax_) --

  app.get('/api/auth/page-watch/presets', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot manage Page Watch presets.' },
      });
    }
    const workspaces = plannerWorkspaces.list();
    const defaultWs = workspaces.find((w) => w.isDefault) ?? workspaces[0] ?? null;
    const presets = await listPresetDetailsForWorkspace(skills, defaultWs?.id ?? null);
    const body: PageWatchPresetListResponse = { presets };
    return reply.send(body);
  });

  app.post('/api/auth/page-watch/presets', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot create Page Watch presets.' },
      });
    }
    const parsed = CreatePageWatchPresetRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid Page Watch preset.',
        },
      });
    }
    try {
      const preset = await createGlobalPreset(skills, parsed.data);
      auditConfigChange(request, 'page watch preset created', {
        slug: preset.slug,
        speechMode: preset.speechMode,
      });
      const body: PageWatchPresetResponse = { preset };
      return reply.code(201).send(body);
    } catch (err) {
      if (err instanceof SkillRegistryError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  app.put<{ Params: { slug: string } }>('/api/auth/page-watch/presets/:slug', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot edit Page Watch presets.' },
      });
    }
    const parsed = UpdatePageWatchPresetRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid Page Watch preset.',
        },
      });
    }
    try {
      const preset = await updateGlobalPreset(skills, request.params.slug, parsed.data);
      auditConfigChange(request, 'page watch preset updated', {
        slug: preset.slug,
        speechMode: preset.speechMode,
      });
      const body: PageWatchPresetResponse = { preset };
      return reply.send(body);
    } catch (err) {
      if (err instanceof SkillRegistryError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  app.delete<{ Params: { slug: string } }>('/api/auth/page-watch/presets/:slug', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot delete Page Watch presets.' },
      });
    }
    try {
      await deleteGlobalPreset(skills, request.params.slug);
      auditConfigChange(request, 'page watch preset deleted', {
        slug: request.params.slug,
      });
      return reply.code(204).send();
    } catch (err) {
      if (err instanceof SkillRegistryError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  // ---- Extension pairing exchange (pinned extension Origin + rate limit) ---

  app.post(
    '/api/page-watch/pair/exchange',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = ExchangePageWatchPairingCodeRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'A pairing code is required.' },
        });
      }

      const exchanged = pageWatchTokens.exchangePairingCode(
        parsed.data.code,
        request.ip,
        parsed.data.label,
      );
      if (!exchanged) {
        request.log.warn({ ip: request.ip }, 'failed page watch pairing code exchange');
        return reply.code(401).send({
          error: { code: 'invalid_pairing_code', message: 'Invalid or expired pairing code.' },
        });
      }

      request.log.info(
        { ip: request.ip, extensionTokenId: exchanged.client.id, label: exchanged.client.label },
        'page watch extension paired',
      );
      const body: ExchangePageWatchPairingCodeResponse = {
        token: exchanged.minted.token,
        client: exchanged.client,
      };
      return reply.code(201).send(body);
    },
  );

  // ---- Extension runtime routes (pinned Origin + `pax_` bearer) ------------

  app.get('/api/page-watch/config', async (_request, reply) => {
    const body: PageWatchConfigResponse = await pageWatch.getConfig();
    return reply.send(body);
  });

  app.get('/api/page-watch/watches', async (_request, reply) => {
    const body: PageWatchListResponse = { watches: pageWatch.listWatches() };
    return reply.send(body);
  });

  app.post('/api/page-watch/watches', async (request, reply) => {
    const parsed = CreatePageWatchRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid request.' },
      });
    }
    try {
      const watch = await pageWatch.createWatch(parsed.data);
      const body: CreatePageWatchResponse = { watch };
      return reply.code(201).send(body);
    } catch (err) {
      if (err instanceof PageWatchError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/api/page-watch/watches/:id', async (request, reply) => {
    const watch = pageWatch.getWatch(request.params.id);
    if (!watch) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Page watch not found.' } });
    }
    return reply.send({ watch });
  });

  app.post<{ Params: { id: string } }>(
    '/api/page-watch/watches/:id/deltas',
    async (request, reply) => {
      const parsed = PageDelta.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid delta payload.' },
        });
      }
      try {
        const result: PostPageWatchDeltaResponse = await pageWatch.ingestDelta(
          request.params.id,
          parsed.data,
        );
        return reply.send(result);
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  /**
   * PA-216: speech audio upload for an active watch (`POST /api/page-watch/:id/audio`,
   * plus `/api/page-watch/watches/:id/audio` alias).
   *
   * Reuses `routes/voice.ts`'s `transcribeVoiceAudioInput` (`live-stt`), gates
   * with the shared `@pocketagent/protocol` `judgeUtterance` harness to drop
   * filler/hallucinations before any `page_delta` or LLM call, and ingests
   * passing transcripts with speaker tags (`tab-audio` -> `other`, `mic` -> `user`).
   * Audio bytes and transcript text are NEVER stored on disk or logged.
   */
  const audioBodyLimit = LIMITS.maxVoiceAudioBase64Chars + 64 * 1024;
  const handleWatchAudio = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const watchId = request.params.id;
    const watch = pageWatch.getWatch(watchId);
    if (!watch) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Page watch not found.' } });
    }
    if (watch.status !== 'active') {
      return reply.code(409).send({ error: { code: 'stopped', message: 'Page watch has already stopped.' } });
    }

    const parsed = PageWatchAudioUploadRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid audio payload.' },
      });
    }

    const startedAt = performance.now();
    const transcribed = await transcribeVoiceAudioInput(
      { db: app.pocket.db, settingsEncKey: config.settingsEncKey, config },
      { audio: parsed.data.audio },
    );
    if (!transcribed.ok) {
      return reply.code(transcribed.statusCode).send({
        error: { code: transcribed.code, message: transcribed.message },
      });
    }
    const transcribeMs = Math.max(0, Math.round(performance.now() - startedAt));

    const judgement = judgeUtterance({
      text: transcribed.result.text,
      words: transcribed.result.words,
      durationSec: transcribed.result.durationSec,
      durationMs: transcribed.durationMs,
      voicedMs: parsed.data.voicedMs,
    });

    const source = parsed.data.source;
    const speaker = resolveSpeakerForSource(source, parsed.data.speaker) ?? (source === 'mic' ? 'user' : 'other');
    const shouldIngest = judgement.verdict === 'send' && parsed.data.ingest !== false;

    // Log ONLY safe metadata (never audio bytes, never transcript text, never URL queries).
    request.log.info(
      {
        watchId,
        source,
        speaker,
        pcmBytes: transcribed.pcmBytes,
        durationMs: Math.round(transcribed.durationMs),
        transcribeMs,
        verdict: judgement.verdict,
        ingested: shouldIngest,
      },
      'page watch audio transcribed',
    );

    if (!shouldIngest) {
      const body: PageWatchAudioUploadResponse = {
        ok: true,
        watchId,
        source,
        speaker,
        verdict: judgement.verdict,
        reason: judgement.reason,
        ingested: false,
        transcribeMs,
      };
      return reply.send(body);
    }

    try {
      const deltaResult = await pageWatch.ingestDelta(watchId, {
        source,
        speaker,
        tabId: parsed.data.tabId,
        url: parsed.data.url,
        ...(parsed.data.title ? { title: parsed.data.title } : {}),
        seq: parsed.data.seq,
        capturedAt: parsed.data.capturedAt ?? Date.now(),
        added: [],
        updated: [],
        removedKeys: [],
        text: transcribed.result.text,
      });
      const body: PageWatchAudioUploadResponse = {
        ok: true,
        watchId,
        source,
        speaker,
        verdict: judgement.verdict,
        reason: judgement.reason,
        ingested: true,
        transcribeMs,
        delta: deltaResult,
      };
      return reply.send(body);
    } catch (err) {
      if (err instanceof PageWatchError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  };

  app.post<{ Params: { id: string } }>(
    '/api/page-watch/:id/audio',
    { bodyLimit: audioBodyLimit },
    handleWatchAudio,
  );
  app.post<{ Params: { id: string } }>(
    '/api/page-watch/watches/:id/audio',
    { bodyLimit: audioBodyLimit },
    handleWatchAudio,
  );

  app.post<{ Params: { id: string } }>(
    '/api/page-watch/watches/:id/stop',
    async (request, reply) => {
      try {
        const watch = pageWatch.stopWatch(request.params.id);
        return reply.send({ watch });
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  // ---- PA-217: Manual "Answer this" + Pin / Dismiss question routes --------

  app.get<{ Params: { id: string } }>(
    '/api/page-watch/watches/:id/questions',
    async (request, reply) => {
      try {
        const body: PageWatchQuestionListResponse = pageWatch.listQuestions(request.params.id);
        return reply.send(body);
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/page-watch/watches/:id/questions/manual',
    async (request, reply) => {
      const parsed = ManualPageWatchQuestionRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Selected text is required.',
          },
        });
      }
      try {
        const body: ManualPageWatchQuestionResponse = await pageWatch.submitManualQuestion(
          request.params.id,
          parsed.data,
        );
        return reply.code(201).send(body);
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string; questionId: string } }>(
    '/api/page-watch/watches/:id/questions/:questionId/pin',
    async (request, reply) => {
      const parsed = PinPageWatchQuestionRequest.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid pin payload.',
          },
        });
      }
      try {
        const body: PageWatchQuestionActionResponse = pageWatch.pinQuestion(
          request.params.id,
          request.params.questionId,
          parsed.data.pinned,
        );
        return reply.send(body);
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string; questionId: string } }>(
    '/api/page-watch/watches/:id/questions/:questionId/dismiss',
    async (request, reply) => {
      try {
        const body: PageWatchQuestionActionResponse = pageWatch.dismissQuestion(
          request.params.id,
          request.params.questionId,
        );
        return reply.send(body);
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );
};
