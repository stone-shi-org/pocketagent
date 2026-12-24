import type { FastifyPluginAsync } from 'fastify';
import {
  AUTH_COOKIE_NAME,
  BrowserClipRequest,
  BrowserContextAudioUploadRequest,
  BrowserTabReadResultPayload,
  BrowserTabsSyncPayload,
  CoderPadSyncPayload,
  CreatePageWatchPairingCodeRequest,
  ExchangePageWatchPairingCodeRequest,
  LIMITS,
  judgeUtterance,
  normalizeVaultKnowledgeConfig,
  type BrowserClipResponse,
  type BrowserClipVaultSummary,
  type BrowserContextAudioUploadResponse,
  type BrowserContextConfigResponse,
  type BrowserContextQuestionListResponse,
  type BrowserContextStatusResponse,
  type BrowserTabsSyncResponse,
  type CoderPadSyncResponse,
  type CreatePageWatchPairingCodeResponse,
  type ExchangePageWatchPairingCodeResponse,
  type PageWatchTokenListResponse,
} from '@pocketagent/protocol';
import { DocWorkspaceNotFoundError } from '../doc-workspaces/index.js';
import { ClipperError } from '../notes/clipper.js';
import { resolveSpeakerForSource } from '../page-watch/fence.js';
import { PageWatchError } from '../page-watch/service.js';
import { openSseStream } from './sse.js';
import { auditConfigChange } from './shared.js';
import { transcribeVoiceAudioInput } from './voice.js';

/**
 * Browser Context & Audio Bridge routes (formerly Page Watch):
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
 *    - `POST /api/page-watch/coderpad/sync`
 *    - `DELETE /api/page-watch/coderpad`
 *    - `POST /api/page-watch/audio`
 *    - `GET /api/page-watch/questions`
 *    - `POST /api/page-watch/questions/:id/dismiss`
 *    - `POST /api/page-watch/questions/:id/focus-answer`
 *
 * 3. PocketAgent Web UI routes under `/api/browser-context/*` (behind normal
 *    browser-session or Hub-proxied auth; `pax_` tokens are 401 here):
 *    - `GET /api/browser-context/status`
 *    - `GET /api/browser-context/events` (SSE stream for live CoderPad & question chips)
 *    - `POST /api/browser-context/questions/:id/dismiss`
 *    - `POST /api/browser-context/clear`
 */
export const pageWatchRoutes: FastifyPluginAsync = async (app) => {
  const { auth, config, pageWatchTokens, pageWatch, docWorkspaces, notesVaultConfig, notesClipper } =
    app.pocket;

  function listClipVaultSummaries(): BrowserClipVaultSummary[] {
    if (!docWorkspaces) return [];
    const vaults: BrowserClipVaultSummary[] = [];
    for (const ws of docWorkspaces.list()) {
      if (ws.kind !== 'notes') continue;
      let knowledgeEnabled = false;
      try {
        if (notesVaultConfig) {
          const cfg = notesVaultConfig.getConfig(ws.id);
          knowledgeEnabled = normalizeVaultKnowledgeConfig(cfg.config.knowledge).enabled;
        }
      } catch {
        knowledgeEnabled = false;
      }
      vaults.push({ id: ws.id, name: ws.name, knowledgeEnabled });
    }
    vaults.sort((a, b) => {
      if (a.knowledgeEnabled !== b.knowledgeEnabled) {
        return a.knowledgeEnabled ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    return vaults;
  }

  // ---- Settings management routes (cookie session) -------------------------

  app.get('/api/auth/page-watch/tokens', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot manage browser extension tokens.' },
      });
    }
    const body: PageWatchTokenListResponse = {
      tokens: pageWatchTokens.list(),
      extensionId: config.extensionId ?? null,
    };
    return reply.send(body);
  });

  app.post('/api/auth/page-watch/pair-code', async (request, reply) => {
    // Invariant: `pax_` tokens may be minted ONLY by a real cookie session
    // (never by a Hub credential, an MCP token, or an existing `pax_` token).
    const cookieSession =
      request.authSession ?? auth.validateSession(request.cookies[AUTH_COOKIE_NAME]);
    if (!cookieSession || request.hubPrincipal || request.mcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'cookie_session_required',
          message: 'Extension pairing codes can only be created from an authenticated browser session.',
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
        error: { code: 'forbidden', message: 'MCP clients cannot revoke browser extension tokens.' },
      });
    }
    const removed = pageWatchTokens.revoke(request.params.id);
    if (!removed) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'No such browser extension token.' },
      });
    }
    auditConfigChange(request, 'page watch extension token revoked', {
      extensionTokenId: request.params.id,
    });
    return reply.code(204).send();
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
        request.log.warn({ ip: request.ip }, 'failed extension pairing code exchange');
        return reply.code(401).send({
          error: { code: 'invalid_pairing_code', message: 'Invalid or expired pairing code.' },
        });
      }

      request.log.info(
        { ip: request.ip, extensionTokenId: exchanged.client.id, label: exchanged.client.label },
        'browser context extension paired',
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
    const body: BrowserContextConfigResponse = {
      ...pageWatch.getConfig(),
      vaults: listClipVaultSummaries(),
    };
    return reply.send(body);
  });

  // Clip active webpage DOM, highlighted selection, or link into a Notes vault's raw/ folder
  app.post('/api/page-watch/clip', { bodyLimit: 512 * 1024 }, async (request, reply) => {
    const parsed = BrowserClipRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid clip request.',
        },
      });
    }
    if (!notesClipper || !docWorkspaces) {
      return reply.code(503).send({
        error: { code: 'unavailable', message: 'Notes clipper service is not available.' },
      });
    }

    const vaults = listClipVaultSummaries();
    let targetVault: BrowserClipVaultSummary | undefined;
    if (parsed.data.vaultId) {
      targetVault = vaults.find((v) => v.id === parsed.data.vaultId);
      if (!targetVault) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'Target Notes vault was not found.' },
        });
      }
    } else {
      targetVault = vaults[0];
      if (!targetVault) {
        return reply.code(404).send({
          error: {
            code: 'no_vault',
            message: 'No Notes vault is registered on this PocketAgent server.',
          },
        });
      }
    }

    try {
      const clipped = await notesClipper.clipBrowserContentToVault(targetVault.id, {
        url: parsed.data.url,
        mode: parsed.data.mode,
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.content !== undefined ? { content: parsed.data.content } : {}),
        ...(parsed.data.selection !== undefined ? { selection: parsed.data.selection } : {}),
        ...(parsed.data.siteName !== undefined ? { siteName: parsed.data.siteName } : {}),
        ...(parsed.data.byline !== undefined ? { byline: parsed.data.byline } : {}),
        ...(parsed.data.sourceTier !== undefined ? { sourceTier: parsed.data.sourceTier } : {}),
        ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
      });
      const res: BrowserClipResponse = {
        ok: true,
        vaultId: targetVault.id,
        vaultName: targetVault.name,
        path: clipped.path,
        title: clipped.title,
        deduplicated: clipped.deduplicated,
        wordCount: clipped.wordCount,
        extractor: clipped.extractor,
      };
      return reply
        .code(clipped.deduplicated ? 200 : 201)
        .header('cache-control', 'no-store')
        .send(res);
    } catch (err) {
      if (err instanceof DocWorkspaceNotFoundError) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'Target Notes vault was not found.' },
        });
      }
      if (err instanceof ClipperError) {
        return reply.code(err.statusCode).send({
          error: { code: err.code, message: err.message },
        });
      }
      request.log.warn({ err }, 'browser extension clip failed');
      return reply.code(500).send({
        error: { code: 'clip_failed', message: 'Could not clip content to vault.' },
      });
    }
  });

  // CoderPad.io incremental snapshot sync (payload up to ~8MB for multi-file scans)
  app.post(
    '/api/page-watch/coderpad/sync',
    { bodyLimit: 8 * 1024 * 1024 },
    async (request, reply) => {
      const parsed = CoderPadSyncPayload.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid CoderPad sync payload.',
          },
        });
      }
      const res: CoderPadSyncResponse = pageWatch.ingestCoderPadSync(parsed.data);
      return reply.send(res);
    },
  );

  app.delete('/api/page-watch/coderpad', async (_request, reply) => {
    pageWatch.clearCoderPadSnapshots();
    return reply.code(204).send();
  });

  // Open Chrome browser tab metadata sync (titles + URLs only — never page bodies)
  app.post('/api/page-watch/tabs/sync', { bodyLimit: 512 * 1024 }, async (request, reply) => {
    const parsed = BrowserTabsSyncPayload.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid open tabs sync payload.',
        },
      });
    }
    const res: BrowserTabsSyncResponse = pageWatch.syncOpenTabs(parsed.data);
    return reply.send(res);
  });

  /**
   * Server -> Chrome extension command SSE stream (`GET /api/page-watch/commands`).
   * Used to pull live readable page content on demand when an AI agent calls
   * `read_open_tab(tab_id)`. Recycles cleanly after 4 minutes (before
   * Chrome MV3's 5-minute single-fetch limit) so the extension reconnects smoothly.
   */
  app.get('/api/page-watch/commands', async (request, reply) => {
    const extraHeaders: Record<string, string> = {};
    if (
      config.extensionId &&
      request.headers.origin === `chrome-extension://${config.extensionId}`
    ) {
      extraHeaders['access-control-allow-origin'] = request.headers.origin;
      extraHeaders['vary'] = 'Origin';
    }

    let unsubscribe: (() => void) | null = null;
    let recycleTimer: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (recycleTimer !== undefined) {
        clearTimeout(recycleTimer);
        recycleTimer = undefined;
      }
      unsubscribe?.();
      unsubscribe = null;
    };

    const sse = openSseStream(request, reply, {
      heartbeatMs: 20_000,
      onClose: cleanup,
      extraHeaders,
    });
    sse.write({ kind: 'connected', serverTime: Date.now() });
    unsubscribe = pageWatch.subscribeExtensionCommands((cmd) => {
      if (sse.closed) return;
      sse.write(cmd);
    });

    // Recycle stream cleanly before Chrome MV3's 5-minute SW fetch timeout.
    recycleTimer = setTimeout(() => {
      if (sse.closed) return;
      sse.write({ kind: 'reconnect' });
      cleanup();
      sse.end();
    }, 4 * 60_000);
    recycleTimer.unref?.();
  });

  // On-demand extracted webpage content posted back by the Chrome extension
  app.post('/api/page-watch/tabs/read-result', { bodyLimit: 512 * 1024 }, async (request, reply) => {
    const parsed = BrowserTabReadResultPayload.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid tab read result payload.',
        },
      });
    }
    const matched = pageWatch.resolveTabReadResult(parsed.data);
    return reply.send({ ok: true, matched });
  });

  /**
   * Speech audio upload (`POST /api/page-watch/audio`).
   * Reuses `transcribeVoiceAudioInput` (`live-stt`), gates with shared
   * `judgeUtterance` to drop filler/hallucinations, records passing utterances
   * in the rolling transcript buffer, and runs fast-model question detection
   * without auto-answering. Audio bytes and transcript text are NEVER stored
   * on disk or logged.
   */
  const audioBodyLimit = LIMITS.maxVoiceAudioBase64Chars + 64 * 1024;
  app.post('/api/page-watch/audio', { bodyLimit: audioBodyLimit }, async (request, reply) => {
    const parsed = BrowserContextAudioUploadRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid audio payload.',
        },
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
    const speaker =
      resolveSpeakerForSource(source, parsed.data.speaker) ?? (source === 'mic' ? 'user' : 'other');
    const shouldIngest = judgement.verdict === 'send';

    // Log ONLY safe metadata — never audio bytes, transcript text, or URL queries.
    request.log.info(
      {
        source,
        speaker,
        pcmBytes: transcribed.pcmBytes,
        durationMs: Math.round(transcribed.durationMs),
        transcribeMs,
        verdict: judgement.verdict,
        ingested: shouldIngest,
      },
      'browser context audio transcribed',
    );

    if (!shouldIngest) {
      const body: BrowserContextAudioUploadResponse = {
        ok: true,
        source,
        speaker,
        verdict: judgement.verdict,
        reason: judgement.reason,
        ingested: false,
        transcribeMs,
        detectedQuestions: [],
      };
      return reply.send(body);
    }

    const result = await pageWatch.ingestAudioTranscript({
      text: transcribed.result.text,
      source,
      speaker,
      tabId: parsed.data.tabId,
      url: parsed.data.url,
      title: parsed.data.title,
      capturedAt: parsed.data.capturedAt,
      detectQuestions: parsed.data.detectQuestions,
    });

    const body: BrowserContextAudioUploadResponse = {
      ok: true,
      source,
      speaker,
      verdict: judgement.verdict,
      reason: judgement.reason,
      ingested: true,
      transcribeMs,
      detectedQuestions: result.detectedQuestions,
    };
    return reply.send(body);
  });

  app.get('/api/page-watch/questions', async (_request, reply) => {
    const body: BrowserContextQuestionListResponse = pageWatch.listQuestions();
    return reply.send(body);
  });

  app.post<{ Params: { id: string } }>(
    '/api/page-watch/questions/:id/dismiss',
    async (request, reply) => {
      try {
        return reply.send(pageWatch.dismissQuestion(request.params.id));
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/page-watch/questions/:id/focus-answer',
    async (request, reply) => {
      try {
        const question = pageWatch.requestAnswerInPa(request.params.id);
        return reply.send({ ok: true, question });
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  // ---- PocketAgent Web UI routes (browser cookie or Hub-proxied auth) ------

  app.get('/api/browser-context/status', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'Use MCP tools to read browser context.' },
      });
    }
    const body: BrowserContextStatusResponse = pageWatch.getStatus();
    return reply.send(body);
  });

  app.get('/api/browser-context/events', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot subscribe to UI SSE streams.' },
      });
    }
    let unsubscribe: (() => void) | null = null;
    const sse = openSseStream(request, reply, {
      heartbeatMs: 25_000,
      onClose: () => {
        unsubscribe?.();
        unsubscribe = null;
      },
    });
    sse.write({ kind: 'snapshot', status: pageWatch.getStatus() });
    unsubscribe = pageWatch.subscribe((event) => {
      if (sse.closed) return;
      sse.write(event);
    });
  });

  app.post<{ Params: { id: string } }>(
    '/api/browser-context/questions/:id/dismiss',
    async (request, reply) => {
      if (request.mcpPrincipal) {
        return reply.code(403).send({
          error: { code: 'forbidden', message: 'MCP clients cannot dismiss UI question chips.' },
        });
      }
      try {
        return reply.send(pageWatch.dismissQuestion(request.params.id));
      } catch (err) {
        if (err instanceof PageWatchError) {
          return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  app.post('/api/browser-context/clear', async (request, reply) => {
    if (request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'forbidden', message: 'MCP clients cannot clear browser context.' },
      });
    }
    pageWatch.clearAllContext();
    return reply.code(204).send();
  });
};
