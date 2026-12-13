import fs from 'node:fs';
import type { Readable } from 'node:stream';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ClipartListQuery,
  ClipartPrefsUpdateRequest,
  DEFAULT_HOLIDAY_REGIONS,
  DownloadRemoteStickerRequest,
  GenerateStickerRequest,
  MAX_CLIPART_PDF_BYTES,
  MAX_CLIPART_ZIP_BYTES,
  MAX_STICKER_RASTER_BYTES,
  RemoteStickerSource,
  StageStickerInVaultRequest,
  StickerOccasion,
  UpdateClipartStickerRequest,
} from '@pocketagent/protocol';
import { ClipartError } from '../clipart/index.js';
import { createPlannerStickerAutoTagger } from '../clipart/auto-tag.js';
import { DocWorkspaceNotFoundError, DocWorkspaceValidationError } from '../doc-workspaces/index.js';
import { listHolidays } from '../notes/holidays.js';
import { SVG_ICON_CSP } from '../security-headers.js';

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}

function refuseDisallowedPrincipal(request: FastifyRequest, reply: FastifyReply): boolean {
  if (
    request.mcpPrincipal !== undefined ||
    request.pageWatchPrincipal !== undefined ||
    (!request.authSession && !request.hubPrincipal)
  ) {
    void reply.code(403).send({
      error: {
        code: 'forbidden',
        message: 'Clipart and planner routes are only reachable with a browser session or bound Hub credential.',
      },
    });
    return true;
  }
  return false;
}

function mapClipartError(reply: FastifyReply, err: unknown): FastifyReply | never {
  if (err instanceof ClipartError) {
    return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
  }
  if (err instanceof DocWorkspaceNotFoundError) {
    return reply.code(404).send({ error: { code: 'not_found', message: err.message } });
  }
  if (err instanceof DocWorkspaceValidationError) {
    return reply.code(400).send({ error: { code: 'bad_request', message: err.message } });
  }
  throw err;
}

async function readStreamBounded(
  body: Readable | Buffer | string | undefined,
  maxBytes: number,
): Promise<Buffer> {
  if (!body) throw new ClipartError('Empty request body.', 'bad_request', 400);
  if (Buffer.isBuffer(body)) {
    if (body.byteLength > maxBytes) {
      throw new ClipartError(`Payload exceeds maximum size (${maxBytes} bytes).`, 'too_large', 413);
    }
    return body;
  }
  if (typeof body === 'string') {
    const buf = Buffer.from(body, 'utf8');
    if (buf.byteLength > maxBytes) {
      throw new ClipartError(`Payload exceeds maximum size (${maxBytes} bytes).`, 'too_large', 413);
    }
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new ClipartError(`Payload exceeds maximum size (${maxBytes} bytes).`, 'too_large', 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const UploadClipartJsonRequest = z.object({
  files: z
    .array(
      z.object({
        fileName: z.string().trim().min(1).max(200),
        dataBase64: z.string().min(1).max(8 * 1024 * 1024),
        name: z.string().trim().max(160).optional(),
        description: z.string().trim().max(500).optional(),
        tags: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
        occasions: z.array(StickerOccasion).max(20).optional(),
        category: z.string().trim().max(60).optional(),
        pack: z.string().trim().max(120).optional(),
        source: z.string().trim().max(240).optional(),
        license: z.string().trim().max(120).optional(),
        attribution: z.string().trim().max(400).optional(),
      }),
    )
    .min(1)
    .max(50),
  autoTag: z.boolean().optional(),
});

export const clipartRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/clipart', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const q = request.query as Record<string, unknown>;
    const parsed = ClipartListQuery.safeParse({
      ...(typeof q.q === 'string' && q.q.trim() ? { q: q.q } : {}),
      ...(typeof q.occasion === 'string' && q.occasion.trim() ? { occasion: q.occasion } : {}),
      ...(typeof q.category === 'string' && q.category.trim() ? { category: q.category } : {}),
      ...(typeof q.pack === 'string' && q.pack.trim() ? { pack: q.pack } : {}),
      ...(q.limit !== undefined ? { limit: Number(q.limit) } : {}),
    });
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid query.' },
      });
    }
    try {
      const res = await app.pocket.clipart.list(parsed.data);
      return noStore(reply).send(res);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.get('/api/clipart/notice', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    await app.pocket.clipart.ensureInitialized();
    const noticeFile = `${app.pocket.clipart.rootDir}/NOTICE.md`;
    const content = fs.existsSync(noticeFile) ? fs.readFileSync(noticeFile, 'utf8') : '';
    return noStore(reply).send({ content });
  });

  app.get('/api/clipart/:id/file', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    try {
      const { bytes, mimeType, sticker } = await app.pocket.clipart.readStickerAsset(id);
      if (sticker.format === 'svg') {
        reply.header('content-security-policy', SVG_ICON_CSP);
      }
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'private, max-age=3600');
      return reply.type(mimeType).send(bytes);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.patch('/api/clipart/:id', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = UpdateClipartStickerRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid metadata update.' },
      });
    }
    try {
      const sticker = await app.pocket.clipart.updateSticker(id, parsed.data);
      return noStore(reply).send({ sticker });
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.delete('/api/clipart/:id', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    try {
      await app.pocket.clipart.deleteSticker(id);
      return noStore(reply).send({ ok: true });
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.post('/api/clipart/prefs', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const parsed = ClipartPrefsUpdateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid prefs payload.' },
      });
    }
    try {
      const prefs = await app.pocket.clipart.updatePrefs(parsed.data);
      return noStore(reply).send(prefs);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.post('/api/clipart/:id/auto-tag', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const target = app.pocket.plannerChats.resolveFastPromptTarget({
      requireChatCapability: true,
      retry: false,
    });
    if (!target) {
      return noStore(reply).code(503).send({
        error: {
          code: 'not_configured',
          message: 'No chat/vision AI model is configured in Settings → Providers & Models.',
        },
      });
    }
    try {
      const autoTagger = createPlannerStickerAutoTagger(app.pocket.plannerChats);
      const sticker = await app.pocket.clipart.runAutoTag(id, autoTagger);
      return noStore(reply).send({
        sticker,
        modelUsed: sticker.aiModel ?? target.label ?? target.modelId,
      });
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.post(
    '/api/clipart/upload',
    { bodyLimit: 12 * 1024 * 1024 },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;
      const parsed = UploadClipartJsonRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid upload body.' },
        });
      }
      try {
        const autoTagger = parsed.data.autoTag
          ? createPlannerStickerAutoTagger(app.pocket.plannerChats)
          : null;
        const files = parsed.data.files.map((f) => ({
          ...f,
          bytes: Buffer.from(f.dataBase64, 'base64'),
        }));
        const result = await app.pocket.clipart.importFiles(files, { autoTagger });
        return noStore(reply).code(201).send(result);
      } catch (err) {
        return mapClipartError(reply, err);
      }
    },
  );

  // Raw binary endpoints for zip and PDF extraction
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => {
      done(null, payload);
    });

    scope.post('/api/clipart/import-zip', async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;
      const q = request.query as Record<string, unknown>;
      const autoTag = q.autoTag === 'true' || q.autoTag === '1';
      try {
        const buf = await readStreamBounded(
          request.body as Readable | Buffer | string | undefined,
          MAX_CLIPART_ZIP_BYTES,
        );
        const autoTagger = autoTag ? createPlannerStickerAutoTagger(app.pocket.plannerChats) : null;
        const result = await app.pocket.clipart.importZip(buf, {
          ...(typeof q.pack === 'string' && q.pack.trim() ? { pack: q.pack.trim() } : {}),
          ...(typeof q.license === 'string' && q.license.trim() ? { license: q.license.trim() } : {}),
          ...(typeof q.attribution === 'string' && q.attribution.trim()
            ? { attribution: q.attribution.trim() }
            : {}),
          autoTagger,
        });
        return noStore(reply).code(201).send(result);
      } catch (err) {
        return mapClipartError(reply, err);
      }
    });

    scope.post('/api/clipart/import-pdf', async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;
      const q = request.query as Record<string, unknown>;
      const autoTag = q.autoTag === 'true' || q.autoTag === '1';
      try {
        const buf = await readStreamBounded(
          request.body as Readable | Buffer | string | undefined,
          MAX_CLIPART_PDF_BYTES,
        );
        const autoTagger = autoTag ? createPlannerStickerAutoTagger(app.pocket.plannerChats) : null;
        const result = await app.pocket.clipart.importFromPdf(buf, {
          ...(typeof q.pack === 'string' && q.pack.trim() ? { pack: q.pack.trim() } : {}),
          ...(typeof q.license === 'string' && q.license.trim() ? { license: q.license.trim() } : {}),
          ...(typeof q.attribution === 'string' && q.attribution.trim()
            ? { attribution: q.attribution.trim() }
            : {}),
          ...(q.maxPages !== undefined && Number.isFinite(Number(q.maxPages))
            ? { maxPages: Math.max(1, Math.min(200, Number(q.maxPages))) }
            : {}),
          ...(q.maxImages !== undefined && Number.isFinite(Number(q.maxImages))
            ? { maxImages: Math.max(1, Math.min(500, Number(q.maxImages))) }
            : {}),
          autoTagger,
        });
        return noStore(reply).code(201).send(result);
      } catch (err) {
        return mapClipartError(reply, err);
      }
    });

    scope.post('/api/clipart/import-raw', async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;
      const q = request.query as Record<string, unknown>;
      const fileName = typeof q.fileName === 'string' && q.fileName.trim() ? q.fileName.trim() : '';
      if (!fileName) {
        return reply.code(400).send({ error: { code: 'bad_request', message: 'Missing fileName query parameter.' } });
      }
      const autoTag = q.autoTag === 'true' || q.autoTag === '1';
      try {
        const buf = await readStreamBounded(
          request.body as Readable | Buffer | string | undefined,
          MAX_STICKER_RASTER_BYTES,
        );
        const autoTagger = autoTag ? createPlannerStickerAutoTagger(app.pocket.plannerChats) : null;
        const result = await app.pocket.clipart.importFiles(
          [
            {
              fileName,
              bytes: buf,
              ...(typeof q.pack === 'string' && q.pack.trim() ? { pack: q.pack.trim() } : {}),
              ...(typeof q.license === 'string' && q.license.trim() ? { license: q.license.trim() } : {}),
              ...(typeof q.attribution === 'string' && q.attribution.trim()
                ? { attribution: q.attribution.trim() }
                : {}),
            },
          ],
          { autoTagger },
        );
        return noStore(reply).code(201).send(result);
      } catch (err) {
        return mapClipartError(reply, err);
      }
    });
  });

  // PA-299 (Ink Notebooks 4): Closed-allowlist remote sticker search, sanitized preview, and download
  app.get('/api/clipart/remote/search', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const q = request.query as Record<string, unknown>;
    if (q.url !== undefined || q.baseUrl !== undefined || q.host !== undefined) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Browser-supplied URLs or hosts are not permitted.' },
      });
    }
    const sourceParsed = RemoteStickerSource.safeParse(
      typeof q.source === 'string' && q.source.trim() ? q.source.trim() : 'iconify',
    );
    if (!sourceParsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Invalid remote sticker source (expected iconify or openclipart).' },
      });
    }
    const query = typeof q.q === 'string' ? q.q.trim() : '';
    const prefix = typeof q.prefix === 'string' && q.prefix.trim() ? q.prefix.trim() : undefined;
    const limit = q.limit !== undefined && Number.isFinite(Number(q.limit)) ? Number(q.limit) : 32;
    try {
      const res = await app.pocket.clipartRemote.search({
        source: sourceParsed.data,
        query,
        limit,
        ...(prefix ? { prefix } : {}),
      });
      return noStore(reply).send(res);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.get('/api/clipart/remote/preview', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const q = request.query as Record<string, unknown>;
    if (q.url !== undefined || q.baseUrl !== undefined || q.host !== undefined) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Browser-supplied URLs or hosts are not permitted.' },
      });
    }
    const source = typeof q.source === 'string' && q.source.trim() ? q.source.trim() : 'iconify';
    try {
      let svg: string;
      if (source === 'iconify') {
        const prefix = typeof q.prefix === 'string' ? q.prefix.trim() : '';
        const name = typeof q.name === 'string' ? q.name.trim() : '';
        svg = await app.pocket.clipartRemote.fetchPreviewSvg({ source: 'iconify', prefix, name });
      } else if (source === 'openclipart') {
        const id = typeof q.id === 'string' ? q.id.trim() : '';
        svg = await app.pocket.clipartRemote.fetchPreviewSvg({ source: 'openclipart', id });
      } else {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid remote preview source.' },
        });
      }
      reply.header('content-security-policy', SVG_ICON_CSP);
      reply.header('x-content-type-options', 'nosniff');
      reply.header('cache-control', 'private, max-age=600');
      return reply.type('image/svg+xml; charset=utf-8').send(svg);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  app.post('/api/clipart/remote/download', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    if (
      request.body &&
      typeof request.body === 'object' &&
      ('url' in request.body || 'baseUrl' in request.body || 'host' in request.body)
    ) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Browser-supplied URLs or hosts are not permitted.' },
      });
    }
    const parsed = DownloadRemoteStickerRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid remote download request.' },
      });
    }
    try {
      // Refine occasions/category/tags via auto-tagging unless explicitly disabled.
      const wantAutoTag = parsed.data.autoTag !== false;
      const autoTagger = wantAutoTag ? createPlannerStickerAutoTagger(app.pocket.plannerChats) : null;
      const res = await app.pocket.clipartRemote.downloadToLibrary(parsed.data, { autoTagger });
      return noStore(reply).code(res.duplicate ? 200 : 201).send(res);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  // PA-299 (Ink Notebooks 4): AI sticker generation status & generation endpoint
  app.get('/api/clipart/generate/status', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    return noStore(reply).send(app.pocket.clipartGenerate.getStatus());
  });

  app.post('/api/clipart/generate', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const parsed = GenerateStickerRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid generate sticker payload.' },
      });
    }
    try {
      const wantAutoTag = parsed.data.autoTag !== false;
      const autoTagger = wantAutoTag ? createPlannerStickerAutoTagger(app.pocket.plannerChats) : null;
      const res = await app.pocket.clipartGenerate.generateSticker(parsed.data, { autoTagger });
      return noStore(reply).code(201).send(res);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  // Vault staging endpoint: copy sticker into `<vault>/Assets/clipart/` (deduped by sha256)
  app.post('/api/notes/vaults/:id/clipart/stage', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const parsed = StageStickerInVaultRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid stage body.' },
      });
    }
    try {
      const res = await app.pocket.clipart.stageStickerInVault(id, parsed.data.stickerId, {
        actor: 'user',
        embedWidth: parsed.data.embedWidth,
      });
      return noStore(reply).send(res);
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });

  // Deterministic holidays endpoints
  app.get('/api/notes/holidays', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const q = request.query as { year?: unknown; regions?: unknown; includeObservances?: unknown };
    const year = q.year !== undefined ? Number(q.year) : new Date().getUTCFullYear();
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Query parameter "year" must be an integer between 1900 and 2100.' },
      });
    }
    const regions =
      typeof q.regions === 'string' && q.regions.trim()
        ? q.regions.split(',').map((r) => r.trim()).filter(Boolean)
        : [...DEFAULT_HOLIDAY_REGIONS];
    const includeObservances =
      q.includeObservances === undefined ? true : q.includeObservances !== 'false' && q.includeObservances !== '0';
    return noStore(reply).send(listHolidays({ year, regions, includeObservances }));
  });

  app.get('/api/notes/vaults/:id/holidays', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const q = request.query as { year?: unknown; regions?: unknown; includeObservances?: unknown };
    const year = q.year !== undefined ? Number(q.year) : new Date().getUTCFullYear();
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Query parameter "year" must be an integer between 1900 and 2100.' },
      });
    }
    try {
      const cfg = app.pocket.notesVaultConfig.getConfig(id);
      const vaultRegions = cfg.config.holidays?.regions;
      const regions =
        typeof q.regions === 'string' && q.regions.trim()
          ? q.regions.split(',').map((r) => r.trim()).filter(Boolean)
          : vaultRegions && vaultRegions.length > 0
            ? vaultRegions
            : [...DEFAULT_HOLIDAY_REGIONS];
      const includeObservances =
        q.includeObservances !== undefined
          ? q.includeObservances !== 'false' && q.includeObservances !== '0'
          : (cfg.config.holidays?.includeObservances ?? true);
      return noStore(reply).send(listHolidays({ year, regions, includeObservances }));
    } catch (err) {
      return mapClipartError(reply, err);
    }
  });
};
