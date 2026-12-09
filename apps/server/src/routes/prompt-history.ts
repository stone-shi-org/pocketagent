import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  PromptCompletionRequest,
  RecordPromptHistoryRequest,
  type DeletePromptHistoryResponse,
  type PromptCompletionResponse,
  type PromptHistoryListResponse,
  type PromptHistoryScopesResponse,
  type PromptVocabularyResponse,
  type RecordPromptHistoryResponse,
} from '@pocketagent/protocol';
import {
  PromptHistoryScopeError,
  resolvePromptHistoryScope,
  type PromptHistoryScopeTarget,
} from '../prompt-history/store.js';
import { collectProjectVocabulary } from '../prompt-history/vocabulary.js';
import { WorkspaceError } from '../workspaces/index.js';
import { auditConfigChange } from './shared.js';

interface PromptHistoryQuery {
  scope?: string;
  sessionId?: string;
  chatId?: string;
  projectPath?: string;
}

/**
 * PA-242: Prompt history is strictly for human browser sessions (and bound
 * Hubs proxying a browser session). External `pam_` / `pan_` / `pax_` tokens
 * are already rejected with 401 by `app.ts`'s `onRequest` hook; this guard
 * also refuses in-process MCP principals (`InternalApiClient`).
 */
function refuseDisallowedPrincipal(
  request: FastifyRequest,
  reply: FastifyReply,
  subject = 'Prompt history',
): boolean {
  if (
    request.mcpPrincipal !== undefined ||
    request.pageWatchPrincipal !== undefined ||
    (!request.authSession && !request.hubPrincipal)
  ) {
    void reply.code(403).send({
      error: {
        code: 'forbidden',
        message: `${subject} is only reachable with a browser session or bound Hub credential.`,
      },
    });
    return true;
  }
  return false;
}

function sendScopeError(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof PromptHistoryScopeError) {
    void reply.code(err.status).send({
      error: { code: err.code, message: err.message },
    });
    return true;
  }
  return false;
}

function queryToTarget(query: PromptHistoryQuery): PromptHistoryScopeTarget {
  return {
    ...(query.scope !== undefined ? { scope: query.scope } : {}),
    ...(query.sessionId !== undefined ? { sessionId: query.sessionId } : {}),
    ...(query.chatId !== undefined ? { chatId: query.chatId } : {}),
    ...(query.projectPath !== undefined ? { projectPath: query.projectPath } : {}),
  };
}

/**
 * PA-242: Server-side human prompt history routes.
 *
 * Security & privacy invariants:
 * - Scope is always validated/derived server-side against `WorkspaceRegistry`
 *   (or existing session / planner chat ids), never a free-form key.
 * - Never reachable from `/mcp` or `isAllowedProvisionRoute`.
 * - Prompt text is never logged; audit/log lines carry scope and counts only.
 */
export const promptHistoryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/prompt-history/scopes', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const summary: PromptHistoryScopesResponse = app.pocket.promptHistory.listScopes();
    return summary;
  });

  app.get<{ Querystring: { sessionId?: string; projectPath?: string } }>(
    '/api/prompt-history/vocabulary',
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;
      const { sessionId, projectPath } = request.query;
      let rawDir: string | null = null;
      if (sessionId !== undefined) {
        const session = app.pocket.sessions.find(sessionId);
        if (!session) {
          return reply.code(404).send({
            error: { code: 'not_found', message: 'No such session.' },
          });
        }
        rawDir = session.cwd;
      } else if (projectPath !== undefined && projectPath.trim().length > 0) {
        rawDir = projectPath;
      } else {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Either sessionId or projectPath is required.' },
        });
      }

      let resolvedDir: string;
      try {
        resolvedDir = await app.pocket.workspaces.resolveWorkspacePath(rawDir);
      } catch (err) {
        if (err instanceof WorkspaceError) {
          const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
          return reply.code(status).send({
            error: { code: err.code, message: err.message },
          });
        }
        throw err;
      }

      const vocab: PromptVocabularyResponse = await collectProjectVocabulary(resolvedDir);
      return vocab;
    },
  );

  app.get<{ Querystring: PromptHistoryQuery }>('/api/prompt-history', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    let scope: string;
    try {
      scope = await resolvePromptHistoryScope(
        {
          workspaces: app.pocket.workspaces,
          sessions: app.pocket.sessions,
          plannerChats: app.pocket.plannerChats,
        },
        queryToTarget(request.query),
      );
    } catch (err) {
      if (sendScopeError(reply, err)) return reply;
      throw err;
    }

    const entries = app.pocket.promptHistory.list(scope);
    const response: PromptHistoryListResponse = { scope, entries };
    return response;
  });

  app.post('/api/prompt-history', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const parsed = RecordPromptHistoryRequest.safeParse(request.body);
    if (!parsed.success) {
      // Never echo request body or prompt text in validation errors.
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid prompt history request.',
        },
      });
    }

    const body = parsed.data;
    let scope: string;
    try {
      scope = await resolvePromptHistoryScope(
        {
          workspaces: app.pocket.workspaces,
          sessions: app.pocket.sessions,
          plannerChats: app.pocket.plannerChats,
        },
        {
          scope: body.scope,
          sessionId: body.sessionId,
          chatId: body.chatId,
          projectPath: body.projectPath,
        },
      );
    } catch (err) {
      if (sendScopeError(reply, err)) return reply;
      throw err;
    }

    if (body.entries !== undefined) {
      const recorded = app.pocket.promptHistory.migrateEntries(scope, body.entries);
      request.log.debug({ scope, count: recorded }, 'migrated prompt history entries');
      const response: RecordPromptHistoryResponse = { scope, entry: null, recorded };
      return response;
    }

    const trimmed = body.text?.trim() ?? '';
    if (!trimmed) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Prompt text must not be empty.' },
      });
    }

    const entry = app.pocket.promptHistory.record(scope, trimmed);
    const response: RecordPromptHistoryResponse = {
      scope,
      entry,
      recorded: entry ? 1 : 0,
    };
    return response;
  });

  app.delete<{ Params: { id: string } }>('/api/prompt-history/:id', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const rawId = request.params.id;
    if (!/^\d+$/.test(rawId)) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Invalid prompt history entry id.' },
      });
    }
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: 'Invalid prompt history entry id.' },
      });
    }

    const removed = app.pocket.promptHistory.deleteById(id);
    if (!removed) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'Prompt history entry not found.' },
      });
    }
    request.log.debug({ id }, 'deleted prompt history entry');
    const response: DeletePromptHistoryResponse = { deleted: 1 };
    return response;
  });

  app.delete<{ Querystring: PromptHistoryQuery }>('/api/prompt-history', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;

    if (request.query.scope?.trim() === 'all') {
      const deleted = app.pocket.promptHistory.clearAll();
      auditConfigChange(request, 'prompt history cleared', { scope: 'all', deleted });
      const response: DeletePromptHistoryResponse = { deleted };
      return response;
    }

    let scope: string;
    try {
      scope = await resolvePromptHistoryScope(
        {
          workspaces: app.pocket.workspaces,
          sessions: app.pocket.sessions,
          plannerChats: app.pocket.plannerChats,
        },
        queryToTarget(request.query),
      );
    } catch (err) {
      if (sendScopeError(reply, err)) return reply;
      throw err;
    }

    const deleted = app.pocket.promptHistory.clearScope(scope);
    auditConfigChange(request, 'prompt history cleared', { scope, deleted });
    const response: DeletePromptHistoryResponse = { deleted };
    return response;
  });

  /**
   * PA-244: Model-backed inline prompt continuation (`POST /api/complete`).
   *
   * Auth & privacy invariants:
   * - Cookie session or bound Hub credential (`pah_`) ONLY. External `pam_` /
   *   `pan_` / `pax_` tokens get 401 from `app.ts`; in-process MCP principals
   *   get 403 here; not reachable from `/mcp` or `isAllowedProvisionRoute`.
   * - Server resolves `autocompleteModelId` and calls the upstream provider;
   *   the browser never sees provider API keys or upstream URLs.
   * - Client disconnects abort the upstream HTTP request immediately.
   * - Drafts, context, and completions are never logged.
   */
  app.post('/api/complete', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Prompt completion')) return reply;

    const parsed = PromptCompletionRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      // Never echo request body or draft text in validation errors.
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid completion request.',
        },
      });
    }

    const body = parsed.data;
    const isWarmup = body.warmup === true;
    if (!isWarmup && body.text.trim().length === 0) {
      const empty: PromptCompletionResponse = { completion: '', latencyMs: null, wireMode: null };
      return reply.header('cache-control', 'no-store').send(empty);
    }

    // Resolve scope history server-side when a target is provided; silently
    // fall back to client-supplied recentPrompts if no valid scope exists.
    let recentPrompts: string[] = [];
    if (
      body.scope !== undefined ||
      body.sessionId !== undefined ||
      body.chatId !== undefined ||
      body.projectPath !== undefined
    ) {
      try {
        const scope = await resolvePromptHistoryScope(
          {
            workspaces: app.pocket.workspaces,
            sessions: app.pocket.sessions,
            plannerChats: app.pocket.plannerChats,
          },
          {
            ...(body.scope !== undefined ? { scope: body.scope } : {}),
            ...(body.sessionId !== undefined ? { sessionId: body.sessionId } : {}),
            ...(body.chatId !== undefined ? { chatId: body.chatId } : {}),
            ...(body.projectPath !== undefined ? { projectPath: body.projectPath } : {}),
          },
        );
        // `list(scope)` returns newest-first; take 5 most recent, oldest-first for natural chronology.
        recentPrompts = app.pocket.promptHistory
          .list(scope)
          .slice(0, 5)
          .reverse()
          .map((e) => e.text);
      } catch {
        // Degrade silently — invalid/unmapped scope just skips server history context.
      }
    }
    if (recentPrompts.length === 0 && body.recentPrompts && body.recentPrompts.length > 0) {
      recentPrompts = body.recentPrompts.slice(-5);
    }

    // Propagate browser AbortController disconnect to the upstream LLM fetch.
    const abortController = new AbortController();
    const onAborted = (): void => abortController.abort();
    const onClose = (): void => {
      if (!reply.raw.writableEnded) {
        abortController.abort();
      }
    };
    request.raw.on('aborted', onAborted);
    reply.raw.on('close', onClose);

    try {
      const result = await app.pocket.promptAutocomplete.complete({
        text: body.text,
        recentPrompts,
        lastAssistantReply: body.lastAssistantReply ?? null,
        warmup: isWarmup,
        ...(body.device !== undefined ? { device: body.device } : {}),
        ...(body.contextLevel !== undefined ? { contextLevel: body.contextLevel } : {}),
        signal: abortController.signal,
      });
      return reply.header('cache-control', 'no-store').send(result);
    } finally {
      request.raw.off('aborted', onAborted);
      reply.raw.off('close', onClose);
    }
  });
};
