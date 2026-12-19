import type { FastifyReply, FastifyRequest } from 'fastify';
import { WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import type { AgentRegistry } from '../agents/registry.js';
import { parsePocketAgentId } from '@pocketagent/protocol';

/**
 * Resolve a browser-supplied `cwd` through workspace containment, writing the
 * error response itself on failure.
 *
 * Pulled out of `routes/sessions.ts` so every route that accepts a directory —
 * session creation, the `/api/projects/*` actions, and worktree creation —
 * maps `WorkspaceError` to a status code exactly one way. Returns `null` once
 * the reply has already been sent; callers should `return reply` in that case.
 */
export async function resolveWorkspaceCwdOrReply(
  workspaces: WorkspaceRegistry,
  cwd: string,
  reply: FastifyReply,
): Promise<string | null> {
  try {
    return await workspaces.resolveWorkspacePath(cwd);
  } catch (err) {
    if (err instanceof WorkspaceError) {
      const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
      void reply.code(status).send({ error: { code: err.code, message: err.message } });
      return null;
    }
    throw err;
  }
}

/**
 * Refuse an agent that cannot run unattended, returning a message or `null`.
 *
 * Shared by scheduled jobs and inbound webhooks because the rule and its reason
 * are identical: delivering a prompt to a terminal session means writing
 * keystrokes into a TUI with no readiness signal and no way to tell a finished
 * turn from a hung one, which is exactly the judgement `terminal/classifier.ts`
 * must never make. Refused at the route rather than silently downgraded.
 *
 * `noun` names the thing being created so the message reads naturally in both
 * callers ("cannot be scheduled" / "cannot be triggered by a webhook").
 */
export function structuredAgentProblem(
  agents: AgentRegistry,
  id: string,
  noun: 'scheduled' | 'triggered by a webhook' | 'started over MCP',
): string | null {
  const adapter = agents.get(id);
  if (adapter === undefined) return `No such agent "${id}".`;
  if (!adapter.transports.includes('structured')) {
    return `${adapter.displayName} cannot be ${noun}: it has no structured mode, and an unattended run has nobody to type at a terminal.`;
  }
  // A structured transport is necessary but not sufficient. The Claude Code
  // third-party variants have one and would run here perfectly well, which is
  // precisely why this check exists: sending a repository to a third-party
  // provider on a timer, or on a stranger's Jira edit, is its own decision and
  // was deliberately left out of PA-19's scope. Rejecting at the route means
  // the boundary cannot be crossed by a hand-written API call either.
  if (adapter.requiresAttendedUse === true) {
    return `${adapter.displayName} cannot be ${noun}: it runs against a third-party provider and is only available for sessions you start yourself.`;
  }
  return null;
}

/**
 * PA-10: the same check, widened to the one place a *Pocket Agent* is also a
 * legal answer — an inbound webhook's `agent`.
 *
 * A Pocket Agent takes a different branch entirely rather than a relaxed
 * version of the same one: the structured-transport requirement is about
 * driving a coding-agent CLI and has no meaning for a planner chat, which is
 * always "structured" in the only sense that matters (a turn with a completion
 * signal, never keystrokes into a TUI). What replaces it is the check that
 * matters here — that the planner workspace the id names still exists — so a
 * webhook cannot be saved pointing at an agent someone deleted.
 *
 * Not applied to cron: `CreateCronJobRequest` still only accepts a coding
 * agent, and `structuredAgentProblem` stays its checker. Widening that is a
 * separate decision with its own disclosure work, not a side effect of this one.
 */
export function webhookAgentProblem(
  agents: AgentRegistry,
  plannerWorkspaces: { get(id: string): unknown },
  id: string,
): string | null {
  const plannerWorkspaceId = parsePocketAgentId(id);
  if (plannerWorkspaceId !== null) {
    return plannerWorkspaces.get(plannerWorkspaceId) === undefined
      ? `No such Pocket Agent. It may have been deleted.`
      : null;
  }
  return structuredAgentProblem(agents, id, 'triggered by a webhook');
}

/**
 * PA-70: one audit line for a configuration mutation, naming the principal.
 *
 * Shared by the five resources a Hub can provision (Pocket Agents, MCP
 * registries, custom Claude providers, global skills, and the planner
 * endpoint) so they cannot drift into five slightly different log shapes, and
 * modelled on the line `POST /api/workspaces/add` already writes: it names the
 * *consequence* rather than the call.
 *
 * **The level depends on the principal, and that is the point.** A change made
 * by a Hub is logged at `warn`, because that is what survives a deployment
 * running at `LOG_LEVEL=warn` — exactly the deployment whose operator will
 * later want to know that something remote reconfigured their machine. The
 * same change made by a browser session is `info`: it is the operator doing it
 * themselves, in front of the editor, and `PlannerAgentEditorPage` auto-saves
 * on every field change, so a `warn` per keystroke would bury the lines that
 * matter under the ones that do not.
 *
 * `by` is `hub:<label>` or `session`, so one grep answers "what did a Hub
 * change here". The fields are ids and names only: never a secret, never the
 * request body — an audit line must not be one step away from recovering a
 * credential.
 */
export function auditConfigChange(
  request: FastifyRequest,
  event: string,
  details: Record<string, unknown> = {},
): void {
  const hub = request.hubPrincipal;
  // PA-118: an MCP client is a remote principal exactly as a Hub is, so its
  // changes are `warn` for the same reason — that line is the record that
  // survives whatever happened on the caller's side.
  const mcp = hub ? undefined : request.mcpPrincipal;
  const fields = {
    ...details,
    by: hub ? `hub:${hub.label}` : mcp ? `mcp:${mcp.label}` : 'session',
    ...(hub ? { hubId: hub.id } : {}),
    ...(mcp ? { mcpClientId: mcp.id } : {}),
  };
  if (hub || mcp) request.log.warn(fields, event);
  else request.log.info(fields, event);
}

/**
 * PA-242 / PA-311: Rejects requests from principals other than a human browser
 * cookie session or a bound Hub credential (`pah_`). External `pam_` / `pan_` /
 * `phm_` / `pax_` bearer tokens are rejected with 401 by `app.ts`'s `onRequest`
 * hook; this guard additionally refuses in-process MCP principals
 * (`InternalApiClient`) and Page Watch principals with 403.
 */
export function refuseDisallowedPrincipal(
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
