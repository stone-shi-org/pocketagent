import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ProjectInfo } from '@pocketagent/protocol';
import {
  clampTitle,
  ContinueQueuedPromptRequest,
  CreateAdoptableSessionRequest,
  CreateSessionRequest,
  isAutoApprovingAgentMode,
  ProjectRequest,
  RemoveChatRequest,
  ResolveSessionPermissionRequest,
  SlashCommandInfo,
  usesClaudeTranscripts,
  WorkspaceRequest,
  type AgentCommandsResponse,
  type ContinueQueuedPromptResponse,
  type ModelInfo,
  type SessionPendingPermissionsResponse,
} from '@pocketagent/protocol';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browseDirectory, discoverFolders } from '../discover/index.js';
import { SessionError, type StructuredLikeSession } from '../sessions/manager.js';
import { PiSession } from '../sessions/pi-session.js';
import { CronServiceError } from '../cron/index.js';
import { readSessionHistory } from '../sessions/history.js';
import { readSessionGitDiff, SessionDiffError } from '../sessions/diff.js';
import {
  listSessionWorkspaceFiles,
  listWorkspaceFiles,
  readSessionWorkspaceFilePreview,
  readWorkspaceFilePreview,
  WorkspaceFileError,
} from '../sessions/workspace-files.js';
import type { HistoryWindowOptions } from '../transcript-search/chunker.js';
import {
  listSessionArtifacts,
  resolveSessionArtifactFile,
} from '../sessions/session-artifacts.js';
import {
  mimeTypeForSessionImage,
  resolveSessionAttachmentDownload,
  resolveSessionImagePath,
} from '../sessions/session-files.js';
import { ARTIFACT_CSP } from '../security-headers.js';
import { WorkspaceError } from '../workspaces/index.js';
import {
  readAgentCommandsCache,
  readAgentDefaults,
  readQueuedPrompt,
  readSessionRow,
} from '../db/index.js';
import { clearChatPin, projectHasPinnedItems } from '../chats/pins.js';
import { readChatReadMarks, sessionAttention } from '../chats/read-marks.js';
import { deriveSetupState, refreshAgentAuthStates } from '../agents/auth-probe.js';
import { refreshAgentVersions } from '../agents/version-probe.js';
import { agentBinaryReport } from '../agents/install.js';
import { refreshHardwareProbe } from '../capabilities/hardware.js';
import { tmuxAdoptionUnavailableMessage } from '../capabilities/host-profile.js';
import { auditConfigChange, refuseDisallowedPrincipal, resolveWorkspaceCwdOrReply } from './shared.js';

export const sessionRoutes: FastifyPluginAsync = async (app) => {
  const { sessions, workspaces, agents, conversations, agyTranscripts, piTranscripts, adoption, projects, db, cron, webhooks, browsers, promptQueue, localCommands, durableTurns, holder } =
    app.pocket;
  /** PA-199 (Round 9 R9-2): single-flight guard per kept prompt id so double-clicks cannot spawn two continuation sessions. */
  const continuingPrompts = new Set<string>();

  // Merges in the per-agent "last observed live" cache (see `agent_defaults`
  // in db/index.ts) so a brand-new chat's composer can pre-select a model
  // and effort even though nothing about model choice is knowable before a
  // session exists to ask. A function rather than inlined at the one route
  // below, now that a second route (`/api/agents/refresh`) needs the exact
  // same merge on the exact same shape after mutating the underlying cache —
  // two copies of this would drift the moment one of the two fields below
  // changed. Still composed at the route layer rather than inside
  // `AgentRegistry.list()`, which has no `db` reference and stays that way.
  function listAgentsWithCache() {
    return {
      agents: agents.list().map((agent) => {
        const cached = readAgentDefaults(db, agent.id);
        const adapter = agents.get(agent.id);
        let cachedModels: ModelInfo[] = [];
        if (cached?.models_json) {
          try {
            cachedModels = JSON.parse(cached.models_json) as ModelInfo[];
          } catch {
            // A malformed cache row must never break the agent list.
          }
        }
        // For adapters with a declared static catalog (custom Claude providers),
        // drop a stale cached model that is no longer in the catalog and fall
        // back to the adapter's configured `defaultModel` rather than `null`
        // (which made the Composer pick `staticModels[0]`).
        const rawCachedModel = cached?.model ?? null;
        const validCachedModel =
          rawCachedModel &&
          (agent.staticModels.length === 0 || agent.staticModels.some((m) => m.value === rawCachedModel))
            ? rawCachedModel
            : null;
        return {
          ...agent,
          defaultModel: validCachedModel ?? adapter?.defaultModel ?? null,
          defaultEffort: cached?.effort ?? null,
          // An adapter-declared catalog replaces the observed cache rather than
          // being merged into it. A Claude Code variant pointed at a third-party
          // endpoint still writes `models_available` into `agent_defaults` like
          // any other agent, but for the *variant* that cached list is whatever
          // the adapter declared anyway — and if it ever were the CLI's own
          // Anthropic catalog, merging would put ids the provider rejects back
          // into the picker. Empty `staticModels` (every stock adapter) leaves
          // this exactly as it was.
          cachedModels: agent.staticModels.length > 0 ? agent.staticModels : cachedModels,
          lastRefreshAt: cached?.last_refresh_at ?? null,
          lastRefreshOk: cached?.last_refresh_ok === null || cached?.last_refresh_ok === undefined
            ? null
            : cached.last_refresh_ok === 1,
          lastRefreshError: cached?.last_refresh_error ?? null,
          // PA-68. Derived here rather than stored, because `available` is
          // recomputed per request and must win: a cached `ready` for an agent
          // whose binary has since been deleted has to read as
          // `not-installed`, never as ready. `deriveSetupState` is the one
          // place that rule lives, shared with the install service so a
          // freshly finished install and the next list agree.
          ...deriveSetupState(agent.available, {
            state: cached?.last_auth_state ?? null,
            detail: cached?.last_auth_detail ?? null,
          }),
          lastInstallAt: cached?.last_install_at ?? null,
          lastInstallOk: cached?.last_install_ok === null || cached?.last_install_ok === undefined
            ? null
            : cached.last_install_ok === 1,
          lastInstallError: cached?.last_install_error ?? null,
          installedVersion: agent.available ? (cached?.last_version ?? null) : null,
          latestVersion: cached?.last_latest_version ?? null,
          hasUpdate: agent.available && cached?.last_has_update === 1,
          // PA-104: which binary runs, whether it is the official install, and
          // every other copy on the host. Filesystem reads only — no
          // subprocess — so it stays inside the budget `available` already
          // spends on this route.
          ...agentBinaryReport(agent.id, agents.get(agent.id)?.bin, undefined, holder),
        };
      }),
    };
  }

  app.get('/api/agents', async () => listAgentsWithCache());

  /**
   * PA-231: read-only cached slash-command list for an agent (scoped to `cwd`
   * when provided, with fallback to the agent's most recently observed list).
   *
   * Strictly cache-only — NEVER spawns the agent CLI (same rule as the auth
   * probe on `GET /api/agents`). Populated write-through from live sessions'
   * `commands_available` events in `SessionManager.wire`.
   */
  app.get<{ Params: { id: string }; Querystring: { cwd?: string } }>(
    '/api/agents/:id/commands',
    async (request, reply): Promise<AgentCommandsResponse> => {
      const agentId = request.params.id;
      if (!agents.get(agentId)) {
        return reply.code(404).send({
          error: 'unknown_agent',
          message: `Unknown agent: ${agentId}`,
        }) as unknown as AgentCommandsResponse;
      }

      const rawCwd = typeof request.query.cwd === 'string' ? request.query.cwd.trim() : '';
      const alternateCwds: string[] = [];
      if (rawCwd) {
        try {
          const resolved = await workspaces.resolveWorkspacePath(rawCwd);
          alternateCwds.push(resolved);
        } catch {
          // Non-fatal: e.g. a deleted worktree from an older finished chat
          // still matches its recorded string key without failing the read.
        }
      }

      const isClaudeVariant = usesClaudeTranscripts(agentId) && agentId !== 'claude';
      const match =
        (rawCwd
          ? readAgentCommandsCache(db, agentId, rawCwd, {
              alternateCwds,
              fallbackToLatest: false,
            }) ??
            (isClaudeVariant
              ? readAgentCommandsCache(db, 'claude', rawCwd, {
                  alternateCwds,
                  fallbackToLatest: false,
                })
              : null)
          : null) ??
        readAgentCommandsCache(db, agentId, null) ??
        (isClaudeVariant ? readAgentCommandsCache(db, 'claude', null) : null);

      let commands: SlashCommandInfo[] = [];
      if (match) {
        try {
          const parsed: unknown = JSON.parse(match.row.commands_json);
          if (Array.isArray(parsed)) {
            commands = parsed.flatMap((entry) => {
              const checked = SlashCommandInfo.safeParse(entry);
              return checked.success ? [checked.data] : [];
            });
          }
        } catch {
          // A malformed cache row must never break the picker read.
        }
        commands = localCommands.augmentCommands(commands, agentId);
      }

      return {
        agentId,
        cwd: match?.row.cwd ?? null,
        exactCwd: match?.exactCwd ?? false,
        updatedAt: match?.row.updated_at ?? null,
        commands,
      };
    },
  );

  /**
   * PA-50: Settings' "Coding Agents" section's "Refresh" button. Re-runs
   * every structured agent's own model discovery (`SessionManager.
   * refreshAgentCatalogs`) with no session created, then answers with the
   * exact same shape `GET /api/agents` does so the section can just replace
   * its list wholesale — the same REPLACE-on-refresh pattern
   * `POST /api/planner/skills/refresh` already uses. Best-effort per agent
   * (see that method's doc comment): this route itself cannot fail on a
   * single agent's probe erroring, only on something wrong with the request
   * itself, so there is no per-agent error response here — `lastRefreshError`
   * on each row is where that surfaces.
   */
  app.post('/api/agents/refresh', async () => {
    // PA-293: Refresh runner executable resolution snapshot before probing so
    // availability, versions, auth states, and binary paths match the runner.
    if (holder.isAvailable()) {
      await holder.refreshRunnerExecutables([...agents.allBins(), 'npm']);
    }
    await Promise.all([
      sessions.refreshAgentCatalogs(),
      refreshAgentAuthStates(db, agents, holder),
      refreshAgentVersions(db, agents, undefined, holder),
      refreshHardwareProbe(),
    ]);
    return listAgentsWithCache();
  });

  /**
   * The home screen: every directory with activity and the chats inside it,
   * plus the "Shell" category beside it.
   *
   * `shells` is a sibling of `projects` rather than another entry in it
   * (PA-25) — see `ProjectService.shells`. One snapshot of `sessions.list()`
   * feeds both, so a session cannot appear in one and be missing from the
   * other because a shell was created between two calls.
   */
  app.get<{ Querystring: { includeHidden?: string } }>('/api/projects', async (request) => {
    const live = sessions.list();
    const list = await projects.list(live, request.query.includeHidden === '1');
    // PA-178: which browser each folder uses, and the browsers worth a tree
    // row. For a person only — an MCP principal (`list_projects`) learns
    // nothing about the shared browsers, which no MCP tool may reach.
    const forPerson = request.mcpPrincipal === undefined && browsers.available().available;
    if (forPerson) {
      const label = (p: ProjectInfo): void => {
        if (!p.cwd.startsWith('virtual:')) p.browserId = browsers.scopeForCwd(p.cwd);
        for (const w of p.worktrees) label(w);
      };
      for (const p of list) label(p);
    }
    return {
      host: projects.host(),
      projects: list,
      shells: projects.shells(live),
      ...(forPerson ? { browsers: browsers.treeEntries() } : {}),
    };
  });

  /**
   * Forget every finished shell session, wherever it ran.
   *
   * Its own route rather than `/api/projects/clear-finished` with a
   * `'virtual:shell'` cwd (PA-25): that endpoint resolves `cwd` as a real
   * directory, so the sentinel needed a special case *before* the resolve, and
   * a caller who forgot it got a 404 from `ENOENT` — which is exactly how the
   * Shell card's own "Clear finished chats" button shipped broken once. With
   * the category no longer pretending to be a folder there is no path to pass,
   * so the route takes no body at all.
   */
  app.post('/api/shells/clear-finished', async (_request, reply) => {
    const removedSessions = sessions.forgetFinishedShells();
    return reply.send({ ok: true, removedSessions, removedConversations: 0 });
  });

  /**
   * Remove a chat from the list.
   *
   * Nothing on disk is deleted. The session record goes, and a conversation is
   * remembered as removed so the next scan of the transcript directory does not
   * quietly put it back. It stays resumable from a terminal.
   */
  app.post('/api/chats/remove', async (request, reply) => {
    const parsed = RemoveChatRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }

    if (parsed.data.conversationId && sessions.isConversationResuming(parsed.data.conversationId)) {
      return reply.code(409).send({
        error: {
          code: 'session_running',
          message: 'Stop this session before removing it.',
        },
      });
    }
    const allSessionsBeforeRemove = sessions.list();
    if (parsed.data.sessionId) {
      try {
        sessions.forget(parsed.data.sessionId, { trash: true });
      } catch (err) {
        if (err instanceof SessionError) {
          // A missing record is the desired end state, so only a *running*
          // session is worth refusing over.
          if (err.code !== 'not_found') {
            return reply
              .code(err.statusCode)
              .send({ error: { code: err.code, message: err.message } });
          }
        } else throw err;
      }
    }
    if (parsed.data.conversationId) {
      sessions.hideChat(parsed.data.conversationId);
      sessions.forgetByConversationId(parsed.data.conversationId, { trash: true });
    }
    clearChatPin(db, {
      sessionId: parsed.data.sessionId ?? null,
      conversationId: parsed.data.conversationId ?? null,
      allSessions: allSessionsBeforeRemove,
    });

    return reply.send({ ok: true });
  });

  /**
   * Forget every finished chat in a directory. Running ones are left alone.
   *
   * Takes a real directory or a deleted worktree directory known to the server.
   * The Shell category has its own route (`/api/shells/clear-finished`) because
   * it has no directory to name — see PA-25 and `ProjectService.shells`; a shell
   * session's own `cwd` column is the pane's real directory, so clearing "every
   * finished shell" was never expressible as a cwd here in the first place.
   */
  app.post('/api/projects/clear-finished', async (request, reply) => {
    const cwd = await resolveProjectCwd(request.body, reply);
    if (cwd === null) return reply;

    let removedSessions = sessions.forgetFinishedIn(cwd, { trash: true });
    let removedConversations = 0;
    const projectList = await projects.list(sessions.list(), true);
    const targetProject = projectList.find((p) => p.cwd === cwd);
    const projectsToClear = targetProject
      ? [targetProject, ...targetProject.worktrees.filter((w) => w.isDeleted)]
      : projectList.flatMap((p) => [p, ...p.worktrees]).filter((p) => p.cwd === cwd);

    for (const p of projectsToClear) {
      const trashOpts = { trash: !p.isDeleted };
      if (p.cwd !== cwd) {
        removedSessions += sessions.forgetFinishedIn(p.cwd, trashOpts);
      }
      for (const chat of [...p.chats, ...p.subagents]) {
        if (chat.live || chat.resuming || chat.pinned) continue;
        if (chat.conversationId) {
          sessions.hideChat(chat.conversationId);
          sessions.forgetByConversationId(chat.conversationId, trashOpts);
          removedConversations++;
        } else if (chat.sessionId) {
          try {
            sessions.forget(chat.sessionId, trashOpts);
          } catch {
            /* ignore if session was already removed */
          }
          removedConversations++;
        }
      }
    }
    return reply.send({ ok: true, removedSessions, removedConversations });
  });

  /**
   * Hiding a project is not deletion — but `ProjectService.list` excludes a
   * hidden directory unconditionally (no live-session exception, unlike a
   * removed workspace root, which at least leaves a running session visible
   * under its old cwd until it finishes). A chat with an open desktop tab
   * would drop out of every future `/api/projects` poll with no way back
   * short of un-hiding blind — see `DesktopShell`'s tab-title fallback,
   * which otherwise has nothing left to show but the session's raw id.
   * Refused the same way `SessionManager.forget` already refuses to remove a
   * single running chat: stop it first, or wait for it to finish.
   */
  app.post('/api/projects/hide', async (request, reply) => {
    const cwd = await resolveProjectCwd(request.body, reply);
    if (cwd === null) return reply;
    if (await hasLiveChatAt(cwd)) {
      return reply.code(409).send({
        error: {
          code: 'session_running',
          message: 'Stop the session running here before hiding this project.',
        },
      });
    }
    if (await hasPinnedChatAt(cwd)) {
      return reply.code(409).send({
        error: {
          code: 'project_has_pinned',
          message: 'Unpin items in this project before hiding it.',
        },
      });
    }
    projects.setHidden(cwd, true);
    return reply.send({ ok: true });
  });

  app.post('/api/projects/unhide', async (request, reply) => {
    const cwd = await resolveProjectCwd(request.body, reply);
    if (cwd === null) return reply;
    projects.setHidden(cwd, false);
    return reply.send({ ok: true });
  });

  /**
   * Validate a directory from the browser for hide/unhide, which only ever
   * write a `project_visibility` row keyed by this string — unlike session
   * creation, nothing here touches the filesystem.
   *
   * The normal path is the same containment check session creation uses:
   * `resolveWorkspacePath` realpaths the directory so a client cannot point
   * at an arbitrary string. But a project's own directory can vanish out from
   * under it — deleting a git worktree removes the folder while its
   * transcripts (and therefore its card on the home screen) live on, and
   * `ProjectService.list` then shows it as an orphaned, no-longer-folded
   * top-level project rather than dropping it. `fs.realpath` throws `ENOENT`
   * for a directory in that state, which used to 404 before `setHidden` ever
   * ran — the button looked broken because the one directory you'd actually
   * want to hide is exactly the one that can no longer resolve. A `not_found`
   * here instead falls back to checking the cwd against the project list the
   * server itself just computed (containment-checked already, not
   * user-supplied), so hiding an orphaned row still works while an arbitrary
   * path a client invents is still rejected.
   */
  async function resolveProjectCwd(body: unknown, reply: FastifyReply): Promise<string | null> {
    const parsed = ProjectRequest.safeParse(body);
    if (!parsed.success) {
      void reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
      return null;
    }
    const cwd = parsed.data.cwd;
    try {
      return await workspaces.resolveWorkspacePath(cwd);
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === 'not_found' && (await isKnownProjectCwd(cwd))) {
        return cwd;
      }
      if (err instanceof WorkspaceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        void reply.code(status).send({ error: { code: err.code, message: err.message } });
        return null;
      }
      throw err;
    }
  }

  /** Whether `cwd` is a project or folded worktree the home screen already shows (or would, with hidden ones included). */
  async function isKnownProjectCwd(cwd: string): Promise<boolean> {
    const known = await projects.list(sessions.list(), true);
    return known.some((p) => p.cwd === cwd || p.worktrees.some((w) => w.cwd === cwd));
  }

  /** Whether `cwd` (or a worktree folded under it) currently has a live or resuming chat. */
  async function hasLiveChatAt(cwd: string): Promise<boolean> {
    const known = await projects.list(sessions.list(), true);
    const match = known.find((p) => p.cwd === cwd) ?? known.flatMap((p) => p.worktrees).find((w) => w.cwd === cwd);
    return (
      match?.chats.some((chat) => chat.live || chat.resuming) ||
      match?.subagents.some((chat) => chat.live || chat.resuming)
    ) ?? false;
  }

  /** Whether `cwd` (or a worktree folded under it) currently has a pinned item. */
  async function hasPinnedChatAt(cwd: string): Promise<boolean> {
    const known = await projects.list(sessions.list(), true);
    const match = known.find((p) => p.cwd === cwd) ?? known.flatMap((p) => p.worktrees).find((w) => w.cwd === cwd);
    return match ? projectHasPinnedItems(match) : false;
  }

  /** On a backend, always answers with itself; the Hub (PA-66) provides the multi-host registry. */
  app.get('/api/hosts', async () => {
    // PA-289: refresh live holder probe (bounded timeout, falls back cleanly when
    // unreachable) so Settings and host views see current version/processCount.
    await app.pocket.holder.probe(sessions.sessionModeCounts());
    return { hosts: [projects.host()] };
  });

  app.get('/api/workspaces', async () => ({ workspaces: await workspaces.list() }));

  function mapWorkspaceFileError(reply: FastifyReply, err: unknown): FastifyReply | never {
    if (err instanceof WorkspaceFileError) {
      return reply
        .code(err.statusCode)
        .header('Cache-Control', 'no-store')
        .send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof WorkspaceError) {
      const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
      return reply
        .code(status)
        .header('Cache-Control', 'no-store')
        .send({ error: { code: err.code, message: err.message } });
    }
    throw err;
  }

  function parseOptionalStrictInt(
    raw: string | undefined,
    fieldName: string,
    reply: FastifyReply,
  ): { ok: true; value: number | undefined } | { ok: false } {
    if (raw === undefined) return { ok: true, value: undefined };
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: true, value: undefined };
    if (!/^-?\d+$/.test(trimmed)) {
      void reply
        .code(400)
        .header('Cache-Control', 'no-store')
        .send({ error: { code: 'bad_request', message: `${fieldName} must be an integer.` } });
      return { ok: false };
    }
    return { ok: true, value: Number.parseInt(trimmed, 10) };
  }

  /**
   * PA-395: Read-only workspace directory listing for a registered project
   * directory (`GET /api/workspaces/files?cwd=...&path=...`).
   * Strictly browser cookie / bound Hub `pah_` auth only, `Cache-Control: no-store`,
   * `resolveWorkspacePath` containment, skipping `.git/` & `node_modules/` by default.
   */
  app.get<{
    Querystring: { cwd?: string; path?: string; recursive?: string; limit?: string };
  }>('/api/workspaces/files', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Workspace files')) return;
    const rawCwd = typeof request.query.cwd === 'string' ? request.query.cwd.trim() : '';
    if (!rawCwd) {
      return reply
        .code(400)
        .header('Cache-Control', 'no-store')
        .send({ error: { code: 'bad_request', message: 'Missing required cwd query parameter.' } });
    }
    const parsedLimit = parseOptionalStrictInt(request.query.limit, 'limit', reply);
    if (!parsedLimit.ok) return reply;
    const recursive = request.query.recursive === '1' || request.query.recursive === 'true';
    try {
      const result = await listWorkspaceFiles({ workspaces }, rawCwd, {
        ...(request.query.path !== undefined ? { relPath: request.query.path } : {}),
        recursive,
        ...(parsedLimit.value !== undefined ? { limit: parsedLimit.value } : {}),
      });
      return reply.header('Cache-Control', 'no-store').send(result);
    } catch (err) {
      return mapWorkspaceFileError(reply, err);
    }
  });

  /**
   * PA-395: Read-only bounded text preview (<= 256 KiB) for a file inside a
   * registered workspace directory (`GET /api/workspaces/file?cwd=...&path=...`).
   */
  app.get<{
    Querystring: { cwd?: string; path?: string; maxBytes?: string };
  }>('/api/workspaces/file', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Workspace file preview')) return;
    const rawCwd = typeof request.query.cwd === 'string' ? request.query.cwd.trim() : '';
    if (!rawCwd) {
      return reply
        .code(400)
        .header('Cache-Control', 'no-store')
        .send({ error: { code: 'bad_request', message: 'Missing required cwd query parameter.' } });
    }
    const parsedMaxBytes = parseOptionalStrictInt(request.query.maxBytes, 'maxBytes', reply);
    if (!parsedMaxBytes.ok) return reply;
    try {
      const result = await readWorkspaceFilePreview({ workspaces }, rawCwd, {
        relPath: request.query.path ?? '',
        ...(parsedMaxBytes.value !== undefined ? { maxBytes: parsedMaxBytes.value } : {}),
      });
      return reply.header('Cache-Control', 'no-store').send(result);
    } catch (err) {
      return mapWorkspaceFileError(reply, err);
    }
  });

  /**
   * Add a project folder.
   *
   * Any absolute directory on this host, which is the point of the feature —
   * but note what it means: from here on, sessions may be started inside it.
   * The check at session creation has not gone away, it now consults a list the
   * user curates rather than one fixed in the environment.
   *
   * `create: true` in the body lets the folder not exist yet — the picker uses
   * this to offer "new folder" alongside picking an existing one, still as one
   * explicit, logged act rather than a silent mkdir.
   */
  app.post('/api/workspaces/add', async (request, reply) => {
    const parsed = WorkspaceRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    try {
      const added = await workspaces.add(parsed.data.path, { create: parsed.data.create });
      app.log.warn(
        { path: added, created: !!parsed.data.create },
        'project folder added; sessions may now run here',
      );
      setImmediate(() => {
        void webhooks.onWorkspacesChanged();
        void app.pocket.transcriptSearch.onWorkspacesChanged();
      });
      return reply.send({ ok: true, path: added, label: workspaces.labelFor(added) });
    } catch (err) {
      if (err instanceof WorkspaceError) {
        const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
        return reply.code(status).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  /** Forget a folder. Sessions already running in it keep running. */
  app.post('/api/workspaces/remove', async (request, reply) => {
    const parsed = WorkspaceRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    if (await hasPinnedChatAt(parsed.data.path)) {
      return reply.code(409).send({
        error: {
          code: 'project_has_pinned',
          message: 'Unpin items in this project before removing it.',
        },
      });
    }
    const removed = workspaces.remove(parsed.data.path);
    if (removed) {
      setImmediate(() => {
        void webhooks.onWorkspacesChanged();
        void app.pocket.transcriptSearch.onWorkspacesChanged();
      });
    }
    return reply.send({ ok: removed });
  });

  /** Folders the agents have run in before, minus the ones already added. */
  app.get('/api/discovered', async () => {
    const added = new Set(workspaces.getRoots());
    const folders = await discoverFolders();
    return {
      folders: folders
        .filter((f) => !added.has(f.path))
        .map((f) => ({ ...f, label: workspaces.labelFor(f.path) })),
    };
  });

  /**
   * List subdirectories, for picking a folder to add.
   *
   * A browser cannot offer an OS directory picker for a path on a *different*
   * machine: `showDirectoryPicker` hands back a handle to the phone's own
   * storage, and a file input never exposes an absolute path. So the host does
   * the listing and the browser navigates it.
   *
   * Read-only, and it can see anything the server's user can. That is a real
   * widening of what the browser learns about this filesystem, and it is the
   * cost of letting you pick any folder rather than a preconfigured one.
   */
  app.get<{ Querystring: { path?: string } }>('/api/browse', async (request, reply) => {
    const requested = request.query.path?.trim() || os.homedir();
    let dir: string;
    try {
      dir = await workspaces.canonicalDirectory(requested);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        const status = err.code === 'not_found' ? 404 : 403;
        return reply.code(status).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }

    const added = new Set(workspaces.getRoots());
    let entries;
    try {
      entries = await browseDirectory(dir);
    } catch {
      return reply
        .code(403)
        .send({ error: { code: 'forbidden', message: 'Directory is not readable.' } });
    }

    const parent = path.dirname(dir);
    return reply.send({
      path: dir,
      label: workspaces.labelFor(dir),
      parent: parent === dir ? null : parent,
      added: added.has(dir),
      entries: entries.map((e) => ({ ...e, added: added.has(e.path) })),
    });
  });

  app.get('/api/sessions', async () => {
    const readMarks = readChatReadMarks(db, 'session');
    return {
      sessions: sessions.list().map((s) => ({
        ...s,
        unread: sessionAttention(s, readMarks).unread,
      })),
    };
  });

  /** Conversations already on disk that can be resumed. */
  app.get('/api/conversations', async () => ({
    conversations: await conversations.list(),
  }));

  /**
   * A conversation's own messages and metadata, with no session involved.
   *
   * Opening a finished chat from the home screen used to resume it into a
   * live session immediately, before anyone had typed a word — a real agent
   * process for every idle tap. This is what that tap hits instead: the
   * transcript read straight off disk, the same way `/api/sessions/:id/history`
   * does for an already-resumed session, just keyed on the conversation
   * itself because there is no session yet to key off of. Creating one is
   * deferred to `POST /api/sessions` with `resumeAgentSessionId`, fired only
   * when a prompt is actually sent from this view.
   */
  /**
   * Stream a validated image referenced from a coding session or saved
   * conversation transcript. Uses `ARTIFACT_CSP` so opening an SVG directly in
   * a new tab runs sandboxed on an opaque origin with no access to the app's
   * cookies or API.
   */
  async function serveSessionImage(
    reply: FastifyReply,
    opts: {
      requestedPath: string | undefined;
      download: string | undefined;
      cwd: string;
      agyArtifactDir?: string | null;
    },
  ) {
    if (!opts.requestedPath) {
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: 'Missing required path query parameter.' } });
    }
    const resolved = await resolveSessionImagePath({
      requestedPath: opts.requestedPath,
      cwd: opts.cwd,
      agyArtifactDir: opts.agyArtifactDir,
    });
    if (!resolved.ok) {
      return reply
        .code(resolved.status)
        .send({ error: { code: resolved.code, message: resolved.message } });
    }
    const isDownload = opts.download === '1' || opts.download === 'true';
    const dispositionType = isDownload ? 'attachment' : 'inline';
    const filename = path.basename(resolved.filePath);

    reply.header('Content-Type', resolved.mimeType);
    reply.header('Content-Length', resolved.size);
    reply.header('Content-Disposition', `${dispositionType}; filename="${encodeURIComponent(filename)}"`);
    reply.header('Content-Security-Policy', ARTIFACT_CSP);
    return reply.send(fs.createReadStream(resolved.filePath));
  }

  app.get<{ Params: { id: string }; Querystring: { path?: string; download?: string } }>(
    '/api/conversations/:id/file',
    async (request, reply) => {
      const info = await conversations.find(request.params.id);
      if (!info) {
        return reply
          .code(404)
          .send({ error: { code: 'not_found', message: 'No such conversation.' } });
      }
      return serveSessionImage(reply, {
        requestedPath: request.query.path,
        download: request.query.download,
        cwd: info.cwd,
      });
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: {
      aroundEventId?: string;
      aroundTurnIndex?: string;
      all?: string;
      maxEvents?: string;
    };
  }>('/api/conversations/:id/history', async (request, reply) => {
    const info = await conversations.find(request.params.id);
    if (!info) {
      return reply
        .code(404)
        .send({ error: { code: 'not_found', message: 'No such conversation.' } });
    }
    const windowOpts = parseHistoryWindowQuery(request.query);
    const events = await conversations.historyForConversation(info, windowOpts);
    return reply.send({ conversation: info, events });
  });

  /** Existing tmux panes that could be adopted. Empty unless enabled and supported by host profile. */
  app.get<{ Querystring: { all?: string } }>('/api/adoptable', async (request) => {
    if (!app.pocket.getHostProfile().tmuxAdoption) {
      return { enabled: false, targets: [] };
    }
    const includeUnrestricted = request.query.all === '1' || request.query.all === 'true';
    const targets = await adoption.list(includeUnrestricted);
    return {
      enabled: adoption.isEnabled() || includeUnrestricted,
      targets,
    };
  });

  /**
   * Start a brand-new named tmux session on the adoption socket and hand back
   * the target for it, the same shape `GET /api/adoptable` returns for one
   * that already existed. The "Shell" dialog immediately follows this with
   * `POST /api/sessions` + `adoptTargetId` to attach — this endpoint only
   * creates, it never attaches, so the two failure modes (tmux rejected the
   * name vs. the attach itself failed) stay distinguishable to the caller.
   *
   * No `adoption.isEnabled()` gate: `GET /api/adoptable?all=1` (what the
   * Shell dialog always polls) already reads this same socket unconditionally
   * — see its own comment — so refusing to *create* there while happily
   * listing and attaching would be a gate with nothing behind it.
   */
  app.post('/api/adoptable', async (request, reply) => {
    if (!app.pocket.getHostProfile().tmuxAdoption) {
      return reply.code(400).send({
        error: {
          code: 'adoption_unsupported',
          message: tmuxAdoptionUnavailableMessage(app.pocket.hostPlatform),
        },
      });
    }
    const parsed = CreateAdoptableSessionRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }

    // Adopted tmux sessions can be in any directory on the host (the user's own
    // terminal, outside configured workspace roots). Validate with
    // canonicalDirectory rather than workspace root containment, matching the
    // rule POST /api/sessions applies to adopted panes.
    let cwd: string;
    if (parsed.data.cwd !== undefined) {
      try {
        cwd = await workspaces.canonicalDirectory(parsed.data.cwd);
      } catch (err) {
        if (err instanceof WorkspaceError) {
          const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
          return reply.code(status).send({ error: { code: err.code, message: err.message } });
        }
        return reply.code(400).send({
          error: { code: 'invalid', message: err instanceof Error ? err.message : 'Invalid directory.' },
        });
      }
    } else {
      cwd = workspaces.getRoots()[0] ?? process.cwd();
    }

    try {
      const target = await adoption.create(parsed.data.name, cwd);
      return reply.code(201).send(target);
    } catch (err) {
      return reply.code(409).send({
        error: {
          code: 'create_failed',
          message: err instanceof Error ? err.message : 'Could not create tmux session.',
        },
      });
    }
  });

  /**
   * The conversation behind a session, as renderable events.
   *
   * Keyed on the session rather than the conversation so the *server* decides
   * which transcript is in play; the browser never names a file. A *live*
   * session that is not itself a resume has no history to show here — its
   * events are being streamed live, and replaying them from disk would
   * double every message (see `resumedConversationId`'s doc comment). A
   * session no longer live has no such buffer to double: whatever its own
   * conversation was, this is the only place left to find it, which is what
   * lets reopening an old, already-finished chat show anything instead of
   * looking empty.
   *
   * Which store reads it back depends on the agent, since each keeps its own
   * transcript in a different place and shape: `ConversationStore` only ever
   * finds Claude's `~/.claude/projects/**.jsonl`; agy and pi each mirror
   * conversations locally too, agy under
   * `~/.gemini/antigravity-cli/brain/<id>/...` and pi under
   * `~/.pi/agent/sessions/<encoded-cwd>/...`, in formats `ConversationStore`
   * cannot parse (`AgyTranscriptStore`/`PiTranscriptStore` doc comments).
   * codex and opencode have no on-disk format worth reading directly (codex's
   * own rollout format is an internal, unstable implementation detail; see
   * `SessionManager.codexHistory`'s doc comment) — those two instead read
   * back through the same shared daemon process a live session would talk
   * to, lazily started if needed.
   */
  app.get<{
    Params: { id: string };
    Querystring: {
      aroundEventId?: string;
      aroundTurnIndex?: string;
      all?: string;
      maxEvents?: string;
    };
  }>('/api/sessions/:id/history', async (request, reply) => {
    const windowOpts = parseHistoryWindowQuery(request.query);
    const { conversationId, events } = await readSessionHistory(
      { sessions, conversations, agyTranscripts, piTranscripts, db, workspaces },
      request.params.id,
      windowOpts,
    );
    if (!conversationId) return reply.send({ events: [] });
    // The transcript is gone, unreadable, or (for `conversations`) outside a
    // workspace root. Not fatal either way: the session still works, it just
    // opens without its backstory.
    return reply.send({ conversationId, events });
  });

  /** Resolve the agent-owned artifact directory for a coding session, if supported. */
  function sessionArtifactDirFor(sessionId: string): { found: boolean; dir: string | null } {
    const info = sessions.find(sessionId);
    if (!info) return { found: false, dir: null };
    if (info.agent !== 'agy') return { found: true, dir: null };
    const conversationId = info.agentSessionId ?? sessions.resumedConversationId(info.id);
    if (!conversationId) return { found: true, dir: null };
    return { found: true, dir: agyTranscripts.artifactDirFor(conversationId) };
  }

  app.get<{ Params: { id: string }; Querystring: { maxChars?: string } }>(
    '/api/sessions/:id/diff',
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Session git diff')) return;

      let maxChars: number | undefined;
      if (request.query.maxChars !== undefined) {
        const raw = request.query.maxChars.trim();
        if (raw.length > 0) {
          if (!/^-?\d+$/.test(raw)) {
            return reply.code(400).send({
              error: { code: 'bad_request', message: 'maxChars must be an integer.' },
            });
          }
          maxChars = Number.parseInt(raw, 10);
        }
      }

      try {
        const result = await readSessionGitDiff(
          { sessions, workspaces },
          request.params.id,
          { maxChars },
        );
        return reply.header('Cache-Control', 'no-store').send(result);
      } catch (err) {
        if (err instanceof SessionDiffError) {
          return reply
            .code(err.statusCode)
            .header('Cache-Control', 'no-store')
            .send({ error: { code: err.code, message: err.message } });
        }
        if (err instanceof WorkspaceError) {
          const status = err.code === 'forbidden' ? 403 : err.code === 'not_found' ? 404 : 400;
          return reply
            .code(status)
            .header('Cache-Control', 'no-store')
            .send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id/artifacts', async (request, reply) => {
    const { found, dir } = sessionArtifactDirFor(request.params.id);
    if (!found) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
    }
    if (!dir) {
      return reply.send({ supported: false, artifacts: [] });
    }
    const artifacts = await listSessionArtifacts(dir);
    return reply.send({ supported: true, artifacts });
  });

  app.get<{ Params: { id: string }; Querystring: { name?: string; download?: string } }>(
    '/api/sessions/:id/artifacts/file',
    async (request, reply) => {
      const { found, dir } = sessionArtifactDirFor(request.params.id);
      if (!found) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
      }
      if (!dir) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'Artifacts are not available for this session.' },
        });
      }
      if (!request.query.name) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Missing required name query parameter.' },
        });
      }
      const resolved = await resolveSessionArtifactFile(dir, request.query.name);
      if (!resolved.ok) {
        return reply
          .code(resolved.status)
          .send({ error: { code: resolved.code, message: resolved.message } });
      }
      const isDownload =
        request.query.download === '1' ||
        request.query.download === 'true' ||
        resolved.mimeType === 'application/octet-stream';
      const dispositionType = isDownload ? 'attachment' : 'inline';
      const filename = path.basename(resolved.filePath);

      reply.header('Content-Type', resolved.mimeType);
      reply.header('Content-Length', resolved.size);
      reply.header('Content-Disposition', `${dispositionType}; filename="${encodeURIComponent(filename)}"`);
      reply.header('Content-Security-Policy', ARTIFACT_CSP);
      return reply.send(fs.createReadStream(resolved.filePath));
    },
  );

  /**
   * PA-395: Read-only directory listing for a session's workspace-contained
   * working directory (`GET /api/sessions/:id/files`).
   * Browser cookie / bound Hub `pah_` auth only, `Cache-Control: no-store`,
   * skipping `.git/` and `node_modules/` by default.
   */
  app.get<{
    Params: { id: string };
    Querystring: { path?: string; recursive?: string; limit?: string };
  }>('/api/sessions/:id/files', async (request, reply) => {
    if (refuseDisallowedPrincipal(request, reply, 'Session workspace files')) return;
    const parsedLimit = parseOptionalStrictInt(request.query.limit, 'limit', reply);
    if (!parsedLimit.ok) return reply;
    const recursive = request.query.recursive === '1' || request.query.recursive === 'true';
    try {
      const result = await listSessionWorkspaceFiles({ sessions, workspaces }, request.params.id, {
        ...(request.query.path !== undefined ? { relPath: request.query.path } : {}),
        recursive,
        ...(parsedLimit.value !== undefined ? { limit: parsedLimit.value } : {}),
      });
      return reply.header('Cache-Control', 'no-store').send(result);
    } catch (err) {
      return mapWorkspaceFileError(reply, err);
    }
  });

  app.get<{
    Params: { id: string };
    Querystring: {
      path?: string;
      download?: string;
      mode?: string;
      preview?: string;
      format?: string;
      maxBytes?: string;
    };
  }>(
    '/api/sessions/:id/file',
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Session file preview')) return;

      const requestedPath = request.query.path;
      const forceTextPreview =
        request.query.mode === 'text' ||
        request.query.preview === '1' ||
        request.query.preview === 'true' ||
        request.query.format === 'json';

      // Preserve inline image streaming (`<img>` transcript references & `download=1`)
      // when an image extension is requested without explicit text preview mode.
      const isImageRef =
        !forceTextPreview &&
        typeof requestedPath === 'string' &&
        mimeTypeForSessionImage(requestedPath.trim()) !== null;

      if (isImageRef) {
        const info = sessions.find(request.params.id);
        if (!info) {
          return reply
            .code(404)
            .header('Cache-Control', 'no-store')
            .send({ error: { code: 'not_found', message: 'No such session.' } });
        }
        const conversationId = info.agentSessionId ?? sessions.resumedConversationId(info.id);
        const agyArtifactDir =
          info.agent === 'agy' && conversationId
            ? agyTranscripts.artifactDirFor(conversationId)
            : null;
        reply.header('Cache-Control', 'no-store');
        return serveSessionImage(reply, {
          requestedPath,
          download: request.query.download,
          cwd: info.cwd,
          agyArtifactDir,
        });
      }

      const parsedMaxBytes = parseOptionalStrictInt(request.query.maxBytes, 'maxBytes', reply);
      if (!parsedMaxBytes.ok) return reply;
      try {
        const result = await readSessionWorkspaceFilePreview(
          { sessions, workspaces },
          request.params.id,
          {
            relPath: requestedPath ?? '',
            ...(parsedMaxBytes.value !== undefined ? { maxBytes: parsedMaxBytes.value } : {}),
          },
        );
        return reply.header('Cache-Control', 'no-store').send(result);
      } catch (err) {
        return mapWorkspaceFileError(reply, err);
      }
    },
  );

  /**
   * PA-236: Download an exported HTML transcript from a session's
   * `.pocketagent/attachments/` directory. Always served with
   * `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and
   * `ARTIFACT_CSP` so exported HTML can never run script on PocketAgent's origin.
   */
  app.get<{ Params: { id: string }; Querystring: { name?: string } }>(
    '/api/sessions/:id/attachments/file',
    async (request, reply) => {
      const info = sessions.find(request.params.id);
      if (!info) {
        return reply
          .code(404)
          .send({ error: { code: 'not_found', message: 'No such session.' } });
      }
      if (!request.query.name) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Missing required name query parameter.' },
        });
      }
      const resolved = await resolveSessionAttachmentDownload({
        cwd: info.cwd,
        filename: request.query.name,
      });
      if (!resolved.ok) {
        return reply
          .code(resolved.status)
          .send({ error: { code: resolved.code, message: resolved.message } });
      }
      reply.header('Content-Type', resolved.mimeType);
      reply.header('Content-Length', resolved.size);
      reply.header(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(resolved.filename)}"`,
      );
      reply.header('Content-Security-Policy', ARTIFACT_CSP);
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.send(fs.createReadStream(resolved.filePath));
    },
  );

  /**
   * PA-236: Export a live pi session via its `export_html` RPC into
   * `<cwd>/.pocketagent/attachments/`, emitting a `command_output` record into
   * the session stream and returning metadata for immediate browser download.
   */
  app.post<{ Params: { id: string }; Body: { filename?: unknown } }>(
    '/api/sessions/:id/export',
    async (request, reply) => {
      const live = sessions.get(request.params.id);
      if (!live) {
        const persisted = sessions.find(request.params.id);
        if (!persisted) {
          return reply
            .code(404)
            .send({ error: { code: 'not_found', message: 'No such session.' } });
        }
        return reply.code(409).send({
          error: {
            code: 'session_not_running',
            message: 'Start or resume the pi session before exporting HTML.',
          },
        });
      }
      if (!(live instanceof PiSession)) {
        return reply.code(400).send({
          error: {
            code: 'unsupported_agent',
            message: 'Server-side HTML export is only supported for live pi sessions.',
          },
        });
      }
      const filenameArg =
        request.body &&
        typeof request.body === 'object' &&
        typeof (request.body as { filename?: unknown }).filename === 'string'
          ? (request.body as { filename: string }).filename
          : '';
      const result = await live.exportHtml(filenameArg);
      if (!result.ok) {
        return reply.code(400).send({
          error: { code: 'export_failed', message: result.error },
        });
      }
      const sizeLabel =
        result.size < 1024
          ? `${result.size} B`
          : result.size < 1024 * 1024
            ? `${(result.size / 1024).toFixed(1)} KB`
            : `${(result.size / (1024 * 1024)).toFixed(2)} MB`;
      live.emitLocalEvent({
        kind: 'command_output',
        id: `lcmd_${crypto.randomBytes(6).toString('hex')}`,
        text: `Exported HTML transcript to \`${result.relPath}\` (${sizeLabel}).`,
      });
      return reply.send({
        filename: result.filename,
        relPath: result.relPath,
        size: result.size,
      });
    },
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const info = sessions.find(request.params.id);
    if (!info) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
    }
    const git = await projects.gitInfoForCwd(info.cwd);
    if (!git) return reply.send(info);
    return reply.send({
      ...info,
      gitBranch: git.gitBranch,
      gitStatus: git.gitStatus,
      gitCommit: git.gitCommit,
      worktreeName: git.worktreeName,
    });
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/continue-after-limit', async (request, reply) => {
    const session = sessions.get(request.params.id);
    if (!session || session.transport !== 'structured' || !session.agentSessionId) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'No resumable live session.' } });
    }
    const limit = session.buffer.findByKind('rate_limit').at(-1);
    if (!limit || limit.resetsAt === null) {
      return reply.code(400).send({ error: { code: 'bad_request', message: 'This provider did not report a reset time.' } });
    }
    try {
      return reply.code(201).send(
        cron.scheduleLimitContinuation({
          sessionId: session.id,
          cwd: session.spec.cwd,
          agent: session.spec.agent,
          agentSessionId: session.agentSessionId,
          resetsAt: limit.resetsAt,
        }),
      );
    } catch (err) {
      if (err instanceof CronServiceError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  app.post('/api/sessions', async (request, reply) => {
    const parsed = CreateSessionRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    const body = parsed.data;

    // PA-169: the loop guard. An MCP client — including the Hub dispatching
    // here on another session's behalf — never gets Fleet MCP attached, so a
    // dispatched session has no Fleet tools to dispatch onward with.
    if (body.attachFleetMcp === true && request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'fleet_mcp_forbidden', message: 'A session an MCP client starts cannot have Fleet MCP attached.' },
      });
    }

    // PA-277: an MCP client cannot attach Browser MCP to a session it starts —
    // only a human starting a session from PocketAgent can opt in.
    if (body.attachBrowserMcp === true && request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'browser_mcp_forbidden', message: 'A session an MCP client starts cannot have Browser MCP attached.' },
      });
    }

    // PA-278: an MCP client cannot attach Desktop MCP to a session it starts —
    // only a human starting a session from PocketAgent can opt in.
    if (body.attachDesktopMcp === true && request.mcpPrincipal) {
      return reply.code(403).send({
        error: { code: 'desktop_mcp_forbidden', message: 'A session an MCP client starts cannot have Desktop MCP attached.' },
      });
    }

    // PA-184: an MCP client cannot start a session in an auto-approving agent
    // mode (`auto`, `accept-edits`, or any mode outside `default`/`plan`).
    if (body.mode !== undefined && isAutoApprovingAgentMode(body.mode) && request.mcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'mode_forbidden',
          message: `An MCP client cannot start a session in an auto-approving mode ("${body.mode}"). Only "default" or "plan" is permitted.`,
        },
      });
    }

    // Adopting a pane takes its working directory from the validated target,
    // not from the request body.
    let adopt: Parameters<typeof sessions.create>[0]['adopt'];
    if (body.adoptTargetId) {
      if (!app.pocket.getHostProfile().tmuxAdoption) {
        return reply.code(400).send({
          error: {
            code: 'adoption_unsupported',
            message: tmuxAdoptionUnavailableMessage(app.pocket.hostPlatform),
          },
        });
      }
      const target = await adoption.resolve(body.adoptTargetId, true);
      if (!target && !adoption.isEnabled()) {
        return reply.code(400).send({
          error: {
            code: 'adoption_disabled',
            message: 'Adopting existing tmux sessions is not enabled on this server.',
          },
        });
      }
      if (!target) {
        return reply.code(404).send({
          error: {
            code: 'not_found',
            message: 'That pane is gone, or is no longer available for adoption.',
          },
        });
      }
      const attach = await adoption.attachCommand(target);
      adopt = {
        command: attach.command,
        args: attach.args,
        // Not `target.cols`/`rows` — see `attachCommand`'s doc comment on
        // `sizeToAttachAt` for why spawning at the window's own listed
        // (content-area) size makes it shrink by one row on every attach.
        cols: attach.clientCols,
        rows: attach.clientRows,
        label: `${target.command} · ${target.sessionName}`,
        // Persisted on the session row (not just used to resolve `target`
        // above) so a later attach to this same pane can be recognized as
        // the same chat — see `ProjectService`'s grouping.
        targetId: target.id,
        sessionName: target.sessionName,
      };
      body.cwd = target.cwd;
    }

    let cwd: string | null;
    if (adopt) {
      try {
        cwd = await workspaces.canonicalDirectory(body.cwd);
      } catch {
        cwd = body.cwd;
      }
    } else {
      cwd = await resolveWorkspaceCwdOrReply(workspaces, body.cwd, reply);
      if (cwd === null) return reply;
    }

    let additionalDirectories: string[] | undefined;
    if (body.additionalDirectories && body.additionalDirectories.length > 0) {
      const resolvedDirs: string[] = [];
      const seen = new Set<string>([cwd]);
      for (const rawDir of body.additionalDirectories) {
        const candidate = rawDir.startsWith('~')
          ? path.join(os.homedir(), rawDir.slice(1))
          : path.isAbsolute(rawDir)
            ? rawDir
            : path.resolve(cwd, rawDir);
        const resolved = await resolveWorkspaceCwdOrReply(workspaces, candidate, reply);
        if (resolved === null) return reply;
        if (!seen.has(resolved)) {
          seen.add(resolved);
          resolvedDirs.push(resolved);
        }
      }
      if (resolvedDirs.length > 0) {
        additionalDirectories = resolvedDirs;
      }
    }

    try {
      const session = await sessions.create({
        agent: body.agent,
        cwd,
        cols: body.cols,
        rows: body.rows,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.transport !== undefined ? { transport: body.transport } : {}),
        ...(body.resumeAgentSessionId !== undefined
          ? { resumeAgentSessionId: body.resumeAgentSessionId }
          : {}),
        forkSession: body.forkSession,
        skipPermissions: body.skipPermissions,
        ...(body.model !== undefined ? { model: body.model } : {}),
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
        ...(body.mode !== undefined ? { mode: body.mode } : {}),
        ...(additionalDirectories ? { additionalDirectories } : {}),
        ...(adopt ? { adopt } : {}),
        ...(body.attachFleetMcp === true ? { attachFleetMcp: true } : {}),
        ...(body.attachBrowserMcp === true ? { attachBrowserMcp: true } : {}),
        ...(body.attachDesktopMcp === true ? { attachDesktopMcp: true } : {}),
      });
      if (body.attachFleetMcp === true) {
        auditConfigChange(request, 'session started with fleet mcp attached', { sessionId: session.id, agent: body.agent });
      }
      if (body.attachBrowserMcp === true) {
        auditConfigChange(request, 'session started with browser mcp attached', { sessionId: session.id, agent: body.agent });
      }
      if (body.attachDesktopMcp === true) {
        auditConfigChange(request, 'session started with desktop mcp attached', { sessionId: session.id, agent: body.agent });
      }
      return reply.code(201).send(sessions.toInfo(session));
    } catch (err) {
      if (err instanceof SessionError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
  });

  /**
   * PA-233: validate a candidate directory for `/add-dir` against the session's
   * `cwd` and configured workspace roots (`fs.realpath` + `path.relative`)
   * before offering to restart the session with `additionalDirectories`.
   */
  app.post<{ Params: { id: string }; Body: { path?: unknown } }>(
    '/api/sessions/:id/validate-dir',
    async (request, reply) => {
      const info = sessions.find(request.params.id);
      if (!info) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'No such session.' } });
      }
      const rawPath =
        request.body && typeof request.body === 'object' && typeof (request.body as { path?: unknown }).path === 'string'
          ? (request.body as { path: string }).path.trim()
          : '';
      if (!rawPath) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Directory path is required.' },
        });
      }
      const candidate = rawPath.startsWith('~')
        ? path.join(os.homedir(), rawPath.slice(1))
        : path.isAbsolute(rawPath)
          ? rawPath
          : path.resolve(info.cwd, rawPath);
      const resolved = await resolveWorkspaceCwdOrReply(workspaces, candidate, reply);
      if (resolved === null) return reply;
      const currentDirs = info.additionalDirectories ?? [];
      const alreadyAttached = resolved === info.cwd || currentDirs.includes(resolved);
      return reply.send({
        path: resolved,
        alreadyAttached,
        currentDirs,
      });
    },
  );

  /**
   * PA-361: Read-only snapshot of pending tool permission requests on a live
   * structured coding session so native Home approval cards can display the
   * tool name and bounded command/input preview before enabling inline Allow.
   *
   * Restricted to cookie sessions and bound Hub credentials (proxying a Hub
   * browser cookie session). Refuses MCP principals, Page Watch tokens, and
   * unauthenticated callers.
   */
  app.get<{ Params: { id: string } }>(
    '/api/sessions/:id/permissions',
    {
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Session pending permissions')) return;
      const session = sessions.get(request.params.id);
      if (!session || session.transport !== 'structured') {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'No such live structured session.' },
        });
      }
      const response: SessionPendingPermissionsResponse = {
        permissions: session.pendingPermissions(),
      };
      return reply.header('cache-control', 'no-store').send(response);
    },
  );

  /**
   * PA-337: Resolve a pending tool-use approval on a live structured coding
   * session over HTTP (used by authenticated iOS/iPadOS lock-screen Allow/Deny
   * notification actions without opening a WebSocket).
   *
   * Restricted to cookie sessions and bound Hub credentials (proxying a Hub
   * browser cookie session). Refuses MCP principals, Page Watch tokens, and
   * unauthenticated callers. `AskUserQuestion` prompts require structured
   * answers and return 409 so the client falls back to opening the session UI.
   */
  app.post<{ Params: { id: string; requestId: string } }>(
    '/api/sessions/:id/permissions/:requestId',
    {
      bodyLimit: 4096,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      if (refuseDisallowedPrincipal(request, reply, 'Session permission decisions')) return;
      const { id, requestId } = request.params;
      if (!requestId || requestId.length > 128) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid permission request id.' },
        });
      }
      const parsed = ResolveSessionPermissionRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'bad_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid permission decision.',
          },
        });
      }
      const session = sessions.get(id);
      if (!session || session.transport !== 'structured') {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'No such live structured session.' },
        });
      }
      const pending = session.pendingPermissions().find((p) => p.id === requestId);
      if (!pending) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'That approval is no longer pending.' },
        });
      }
      if (pending.questions !== null) {
        return reply.code(409).send({
          error: {
            code: 'question_requires_in_app_answer',
            message: 'This prompt asks a question and must be answered inside PocketAgent.',
          },
        });
      }
      const ok = session.resolvePermission(requestId, parsed.data.decision, parsed.data.message);
      if (!ok) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'That approval is no longer pending.' },
        });
      }
      auditConfigChange(request, 'session permission resolved via HTTP', {
        sessionId: id,
        requestId,
        decision: parsed.data.decision,
      });
      return reply.header('cache-control', 'no-store').send({ ok: true });
    },
  );

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    try {
      sessions.terminate(request.params.id);
    } catch (err) {
      if (err instanceof SessionError) {
        return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
    const info = sessions.find(request.params.id);
    return reply.send(info ?? { ok: true });
  });

  /**
   * PA-199 (Round 9 R9-1 / R9-2): server-side "Continue in chat" handoff for a
   * kept prompt row (`failed_reason !== null`).
   *
   * - Checks the boot gate FIRST (`409 session_resuming`).
   * - If a live structured session already holds the conversation (R9-1), routes
   *   the kept prompt onto that live holder without creating a second session.
   * - Otherwise creates a new continuation session via `sessions.create(...)`
   *   (with `resumeAgentSessionId`, `forkSession: false`, workspace containment
   *   validated) and atomically re-keys the kept row onto it (R9-2) so the row
   *   survives until delivery is confirmed even if the client never mounts the
   *   new pane.
   */
  app.post<{ Params: { id: string; promptId: string } }>(
    '/api/sessions/:id/queued-prompts/:promptId/continue',
    async (request, reply) => {
      const { id, promptId } = request.params;
      const parsed = ContinueQueuedPromptRequest.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'invalid_request',
            message: parsed.error.issues[0]?.message ?? 'Invalid request body.',
          },
        });
      }
      if (continuingPrompts.has(promptId)) {
        return reply.code(409).send({
          error: { code: 'conflict', message: 'That kept message is already being handed off.' },
        });
      }

      const row = readQueuedPrompt(db, promptId);
      if (!row || row.session_id !== id) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'That queued message is no longer waiting.' },
        });
      }
      if (row.failed_reason === null || row.failed_reason === undefined) {
        return reply.code(409).send({
          error: { code: 'conflict', message: 'That message is still queued for delivery.' },
        });
      }

      const source = sessions.find(id);
      if (!source || source.transport !== 'structured' || !source.agentSessionId) {
        return reply.code(409).send({
          error: {
            code: 'not_resumable',
            message: 'This session has no conversation that can be continued.',
          },
        });
      }

      // Boot gate FIRST (Round 5 Rule A / Round 6 C2).
      const resuming =
        durableTurns.resumingSessionFor(id) ??
        durableTurns.resumingSessionFor(source.agentSessionId);
      if (resuming) {
        return reply.code(409).send({
          error: {
            code: 'session_resuming',
            message: `Session ${resuming.sessionId} is currently resuming after a server restart; wait for it to resume instead.`,
          },
        });
      }

      continuingPrompts.add(promptId);
      try {
        // Re-check row presence inside the single-flight guard.
        const currentRow = readQueuedPrompt(db, promptId);
        if (!currentRow || currentRow.session_id !== id || currentRow.failed_reason === null) {
          return reply.code(404).send({
            error: { code: 'not_found', message: 'That queued message is no longer waiting.' },
          });
        }

        // Round 9 R9-1: if a live sibling already holds this conversation,
        // route the kept prompt to that live holder instead of spawning another
        // live session on the same transcript and checkout.
        let target: StructuredLikeSession;
        let createdNew = false;
        const liveHolder = sessions.findLiveConversationHolder(source.agentSessionId);
        if (liveHolder) {
          target = liveHolder;
        } else {
          const cwd = await resolveWorkspaceCwdOrReply(workspaces, source.cwd, reply);
          if (cwd === null) return reply;
          const sessionRow = readSessionRow(db, id);
          try {
            const created = await sessions.create({
              agent: parsed.data.agent ?? source.agent,
              cwd,
              cols: 80,
              rows: 24,
              transport: 'structured',
              resumeAgentSessionId: source.agentSessionId,
              forkSession: false,
              title: clampTitle(source.title),
              skipPermissions: sessionRow?.explicit_skip_permissions === 1,
              ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
              ...(parsed.data.effort !== undefined ? { effort: parsed.data.effort } : {}),
            });
            target = created as StructuredLikeSession;
            createdNew = true;
          } catch (err) {
            if (err instanceof SessionError) {
              return reply
                .code(err.statusCode)
                .send({ error: { code: err.code, message: err.message } });
            }
            throw err;
          }
        }

        // Round 9 R9-2: re-key the kept row onto `target` and hand off via
        // `PromptQueueService` so the row remains durably in SQLite until
        // delivery is confirmed.
        const handoff = promptQueue.handoffKeptPrompt(promptId, target);
        if (handoff === null) {
          return reply.code(404).send({
            error: { code: 'not_found', message: 'That queued message is no longer waiting.' },
          });
        }
        if (handoff.delivered === 'failed') {
          return reply.code(409).send({
            error: { code: 'not_running', message: handoff.reason },
          });
        }
        const response: ContinueQueuedPromptResponse = {
          session: sessions.toInfo(target),
          delivered: handoff.delivered,
          ...(handoff.delivered === 'queued' ? { position: handoff.position } : {}),
        };
        return reply.code(createdNew ? 201 : 200).send(response);
      } finally {
        continuingPrompts.delete(promptId);
      }
    },
  );

  /**
   * PA-199 (Round 8 S1): cancel a queued or failed-reactivation prompt scoped
   * to a session.
   */
  app.delete<{ Params: { id: string; promptId: string } }>(
    '/api/sessions/:id/queued-prompts/:promptId',
    async (request, reply) => {
      const { id, promptId } = request.params;
      if (!promptQueue.cancelForSession(id, promptId)) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'That queued message is no longer waiting.' },
        });
      }
      return reply.code(204).send();
    },
  );
};

function parseHistoryWindowQuery(query: {
  aroundEventId?: string;
  aroundTurnIndex?: string;
  all?: string;
  maxEvents?: string;
}): HistoryWindowOptions | undefined {
  const opts: HistoryWindowOptions = {};
  let hasAny = false;

  if (typeof query.aroundEventId === 'string' && query.aroundEventId.trim().length > 0) {
    opts.aroundEventId = query.aroundEventId.trim();
    hasAny = true;
  }
  if (typeof query.aroundTurnIndex === 'string' && /^\d+$/.test(query.aroundTurnIndex.trim())) {
    const parsed = Number.parseInt(query.aroundTurnIndex.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      opts.aroundTurnIndex = parsed;
      hasAny = true;
    }
  }
  if (query.all === '1' || query.all === 'true') {
    opts.all = true;
    hasAny = true;
  }
  if (typeof query.maxEvents === 'string' && /^\d+$/.test(query.maxEvents.trim())) {
    const parsed = Number.parseInt(query.maxEvents.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      opts.maxEvents = parsed;
      hasAny = true;
    }
  }

  return hasAny ? opts : undefined;
}
