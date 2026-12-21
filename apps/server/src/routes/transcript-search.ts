import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  TranscriptSearchReindexRequest,
  TranscriptSearchRequest,
  type TranscriptSearchReindexResponse,
} from '@pocketagent/protocol';
import { WorkspaceError } from '../workspaces/index.js';

function noStore(reply: FastifyReply): FastifyReply {
  return reply.header('cache-control', 'no-store');
}

/**
 * PA-321 (Epic PA-320): Standalone chat transcript search API routes.
 *
 * Protected by `app.ts`'s `onRequest` authentication gate (browser cookie
 * session or bound Hub `pah_` credential — identical posture to
 * `/api/notes/search`). Never logs raw query or snippet text.
 */
export const transcriptSearchRoutes: FastifyPluginAsync = async (app) => {
  app.post('/api/transcripts/search', async (request, reply) => {
    const parsed = TranscriptSearchRequest.safeParse(request.body);
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid search request.',
        },
      });
    }

    try {
      const response = await app.pocket.transcriptSearch.search(parsed.data);
      return noStore(reply).send(response);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        return noStore(reply).code(status).send({
          error: { code: err.code, message: err.message },
        });
      }
      throw err;
    }
  });

  app.get('/api/transcripts/search/status', async (_request, reply) => {
    const status = app.pocket.transcriptSearch.getStatus();
    return noStore(reply).send(status);
  });

  app.post('/api/transcripts/search/reindex', async (request, reply) => {
    const parsed = TranscriptSearchReindexRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return noStore(reply).code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid reindex request.',
        },
      });
    }

    const mode = parsed.data.mode;
    const status = await app.pocket.transcriptSearch.reindex(mode);
    const response: TranscriptSearchReindexResponse = {
      ok: true,
      mode,
      status,
    };
    return noStore(reply).send(response);
  });
};
