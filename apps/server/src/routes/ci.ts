import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  CreateCiConnectionRequest,
  MarkAgentBuildsSeenRequest,
  SendCiFailureRequest,
  UpdateCiConnectionRequest,
  type AgentBuildsListResponse,
  type CiConnectionListResponse,
  type MarkAgentBuildsSeenResponse,
} from '@pocketagent/protocol';
import { CiConnectionError } from '../ci/connections-store.js';
import { CiFailureSendError } from '../ci/failure-logs.js';
import { auditConfigChange } from './shared.js';

/**
 * PA-259: CI server credentials and agent build watches are strictly for
 * browser cookie sessions and bound Hub credentials (`pah_`).
 *
 * External `pam_` / `pan_` / `phm_` / `pax_` bearer tokens are rejected with
 * 401 by `app.ts`'s `onRequest` hook; this in-handler guard additionally
 * refuses in-process MCP principals (`InternalApiClient`) with 403. These
 * routes are deliberately excluded from `isAllowedProvisionRoute`, `/mcp`,
 * and `update_settings`.
 */
function refuseDisallowedPrincipal(request: FastifyRequest, reply: FastifyReply): boolean {
  if (
    request.mcpPrincipal !== undefined ||
    request.pageWatchPrincipal !== undefined ||
    (!request.authSession && !request.hubPrincipal)
  ) {
    void reply.code(403).send({
      error: {
        code: 'forbidden',
        message: 'CI build watch is only reachable with a browser session or bound Hub credential.',
      },
    });
    return true;
  }
  return false;
}

function mapConnectionError(reply: FastifyReply, err: unknown): FastifyReply | never {
  if (err instanceof CiConnectionError) {
    return reply.code(err.statusCode).send({
      error: { code: err.code, message: err.message },
    });
  }
  throw err;
}

/**
 * PA-259: `/api/ci/connections*` and `/api/ci/agent-builds*` routes.
 *
 * Security invariants:
 * - No reveal route; tokens are write-only and never appear in responses or logs.
 * - Every connection mutation is audited via `auditConfigChange` with IDs/names only.
 * - `GET /api/ci/agent-builds` carries IDs, keys, states, timing, CI links, and
 *   chat titles only (never commit messages or Bamboo `triggerSentence`).
 */
export const ciRoutes: FastifyPluginAsync = async (app) => {
  const { ci } = app.pocket;

  app.get('/api/ci/connections', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const body: CiConnectionListResponse = {
      connections: ci.connections.list(),
      encryptionAvailable: ci.connections.encryptionAvailable,
    };
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.post('/api/ci/connections', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const parsed = CreateCiConnectionRequest.safeParse(request.body);
    if (!parsed.success) {
      // Never echo request body or token in validation errors.
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid CI connection body.',
        },
      });
    }
    try {
      const created = ci.connections.create(parsed.data);
      ci.tracker.onConnectionsChanged();
      auditConfigChange(request, 'ci connection created', {
        connectionId: created.id,
        kind: created.kind,
        label: created.label,
        baseUrl: created.baseUrl,
        ...(created.sshHost ? { sshHost: created.sshHost } : {}),
      });
      return reply.code(201).header('cache-control', 'no-store').send(created);
    } catch (err) {
      return mapConnectionError(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>('/api/ci/connections/:id', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const parsed = UpdateCiConnectionRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid CI connection update.',
        },
      });
    }
    try {
      const updated = ci.connections.update(request.params.id, parsed.data);
      ci.tracker.onConnectionsChanged();
      auditConfigChange(request, 'ci connection updated', {
        connectionId: updated.id,
        kind: updated.kind,
        // Field names only — never the token value.
        fields: Object.keys(parsed.data),
        rekeyed: Boolean(parsed.data.token && parsed.data.token.trim().length > 0),
      });
      return reply.header('cache-control', 'no-store').send(updated);
    } catch (err) {
      return mapConnectionError(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/ci/connections/:id', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    if (!ci.connections.remove(request.params.id)) {
      return reply.code(404).send({
        error: { code: 'not_found', message: 'No such CI connection.' },
      });
    }
    ci.tracker.onConnectionsChanged();
    auditConfigChange(request, 'ci connection deleted', {
      connectionId: request.params.id,
    });
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/ci/connections/:id/test', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    try {
      const result = await ci.testConnection(request.params.id);
      return reply.header('cache-control', 'no-store').send(result);
    } catch (err) {
      return mapConnectionError(reply, err);
    }
  });

  app.get('/api/ci/agent-builds', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const body: AgentBuildsListResponse = ci.tracker.list();
    return reply.header('cache-control', 'no-store').send(body);
  });

  app.post('/api/ci/agent-builds/seen', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;
    const parsed = MarkAgentBuildsSeenRequest.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'bad_request',
          message: parsed.error.issues[0]?.message ?? 'Invalid seen request.',
        },
      });
    }
    const marked = ci.tracker.markSeen(parsed.data.ids);
    const body: MarkAgentBuildsSeenResponse = { ok: true, marked };
    return reply.header('cache-control', 'no-store').send(body);
  });

  /**
   * PA-395: Read-only bounded CI build log tail for a watched agent build.
   *
   * Reuses `apps/server/src/ci/failure-logs.ts` bounded tail fetch & sanitization.
   * Strictly browser cookie session or bound Hub credential (`pah_`) only;
   * `Cache-Control: no-store`; never logs raw log text.
   */
  app.get<{
    Params: { id: string };
    Querystring: { buildKey?: string; maxLines?: string };
  }>('/api/ci/agent-builds/:id/logs', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply)) return reply;

    let buildKey: string | undefined;
    if (typeof request.query.buildKey === 'string') {
      const trimmed = request.query.buildKey.trim();
      if (trimmed.length > 256) {
        return reply
          .code(400)
          .header('cache-control', 'no-store')
          .send({ error: { code: 'bad_request', message: 'buildKey is too long.' } });
      }
      if (trimmed.length > 0) buildKey = trimmed;
    }

    let maxLines: number | undefined;
    if (request.query.maxLines !== undefined) {
      const raw = request.query.maxLines.trim();
      if (raw.length > 0) {
        if (!/^-?\d+$/.test(raw)) {
          return reply
            .code(400)
            .header('cache-control', 'no-store')
            .send({ error: { code: 'bad_request', message: 'maxLines must be an integer.' } });
        }
        maxLines = Number.parseInt(raw, 10);
      }
    }

    try {
      const result = await ci.readBuildLogs(request.params.id, {
        ...(buildKey ? { buildKey } : {}),
        ...(maxLines !== undefined ? { maxLines } : {}),
      });
      return reply.header('cache-control', 'no-store').send(result);
    } catch (err) {
      if (err instanceof CiFailureSendError) {
        return reply
          .code(err.statusCode)
          .header('cache-control', 'no-store')
          .send({ error: { code: err.code, message: err.message } });
      }
      return mapConnectionError(reply.header('cache-control', 'no-store'), err);
    }
  });

  /**
   * PA-262: Human-triggered "Send failure to agent".
   *
   * Strictly browser cookie session or bound Hub credential (`pah_`) only;
   * `pam_` / `pan_` / `phm_` / `pax_` bearers and in-process MCP principals
   * are refused. Never logs CI log text or the formatted prompt.
   */
  app.post<{ Params: { id: string } }>(
    '/api/ci/agent-builds/:id/send-failure',
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply)) return reply;
      const parsed = SendCiFailureRequest.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid send-failure request.',
          },
        });
      }
      try {
        const result = await ci.sendFailureToAgent(request.params.id, {
          ...(parsed.data.buildKey ? { buildKey: parsed.data.buildKey } : {}),
        });
        // Metadata only — NEVER log fetched log text or prompt content.
        auditConfigChange(request, 'ci failure sent to agent', {
          watchId: result.watchId,
          buildKey: result.buildKey,
          chatKind: result.chatKind,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.chatId ? { chatId: result.chatId } : {}),
          delivery: result.delivery,
          resumed: result.resumed,
          truncated: result.truncated,
          lineCount: result.lineCount,
          byteCount: result.byteCount,
        });
        return reply.header('cache-control', 'no-store').send(result);
      } catch (err) {
        if (err instanceof CiFailureSendError) {
          return reply.code(err.statusCode).send({
            error: { code: err.code, message: err.message },
          });
        }
        return mapConnectionError(reply, err);
      }
    },
  );
};
