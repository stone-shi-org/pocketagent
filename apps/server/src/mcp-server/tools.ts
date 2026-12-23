import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AttachmentIdList,
  clampTitle,
  EffortLevel,
  IsoDateString,
  MAX_ATTACHMENT_NAME_CHARS,
  MAX_ATTACHMENTS_PER_PROMPT,
  MAX_MCP_ATTACHMENT_BYTES,
  MCP_SERVER_PATH,
  NoteAnnotationKind,
  sanitizeUntrustedText,
  StickerOccasion,
  TranscriptSearchKindFilter,
  TranscriptSearchSort,
  type AgentInfo,
  type HostCapabilities,
  type McpDispatchOrigin,
  type McpProtocolEra,
  type McpScope,
  type ProjectInfo,
  type SessionInfo,
} from '@pocketagent/protocol';
import type { PocketContext } from '../types.js';
import type { McpClientIdentity } from '../auth/mcp-tokens.js';
import { readMcpOwnedWork } from '../db/index.js';
import { wrapUntrustedFileFence } from '../doc-workspaces/index.js';
import { execSafeGit } from '../git/safe-git.js';
import type { StructuredLikeSession } from '../sessions/manager.js';
import { summarizeEvents, truncate, truncateTail } from '../planner/tools.js';
import {
  GENERATED_IMAGE_ASPECT_RATIOS,
  MAX_GENERATED_IMAGE_BYTES,
  detectRasterImageFormat,
  type GeneratedImageAspectRatio,
} from '../clipart/generate.js';
import {
  executeGetPlannerLayoutTool,
  executeListHolidaysTool,
  executeSearchStickersTool,
  renderInkPageForTool,
} from '../planner/ink-notebook-tools.js';
import type { InternalApiClient } from './internal-api.js';
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  type McpWorkService,
  type StartSessionInput,
  type TurnResult,
} from './work.js';

/**
 * PA-118: the MCP tool catalog.
 *
 * Every tool is a thin adapter over something that already exists — a service
 * call, or (for the tools that mirror a route) an in-process call to that very
 * route through `InternalApiClient`, so validation, response shapes and audit
 * lines are the route's own. Nothing here is a second implementation of a rule.
 *
 * What is *absent* is as deliberate as what is present, and a test
 * (`mcp-server-tools.test.ts`) pins it: no tool answers an approval, no input
 * carries `skipPermissions` or `force`, nothing takes an executable or argv,
 * nothing installs an agent or restarts the server, and the planner's raw
 * `exec_command`/`bash`/`write_file`/`rmdir` are not re-exported — MCP has no
 * pause/resume, so those would be a remote shell with no approval gate at all.
 */

export interface McpToolContext {
  principal: McpClientIdentity;
  /** PocketAgent hops already behind this request (`MCP_DEPTH_HEADER`). */
  depth: number;
  /**
   * PA-171: where a Hub says this work came from — set only when a
   * Hub-backed principal carried `MCP_DISPATCH_ORIGIN_META_KEY`. Used for one
   * decision only: whether this host's "webhook runs dispatched through the
   * Hub may skip approvals" setting applies.
   */
  dispatchOrigin?: McpDispatchOrigin | null;
  /** Which MCP protocol era this call arrived on. */
  era: McpProtocolEra;
  /** The revision a modern request declared; `null` on a legacy session. */
  protocolVersion: string | null;
  signal: AbortSignal;
  progress: (message: string, elapsedMs: number) => void;
}

export interface McpToolDeps {
  pocket: PocketContext;
  work: McpWorkService;
  api: InternalApiClient;
}

export interface McpImageToolResult {
  __mcpImageResult: true;
  text: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  data: string;
}

export function isMcpImageToolResult(value: unknown): value is McpImageToolResult {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { __mcpImageResult?: unknown }).__mcpImageResult === true &&
    typeof (value as { text?: unknown }).text === 'string' &&
    typeof (value as { data?: unknown }).data === 'string' &&
    ((value as { mimeType?: unknown }).mimeType === 'image/png' ||
      (value as { mimeType?: unknown }).mimeType === 'image/jpeg' ||
      (value as { mimeType?: unknown }).mimeType === 'image/webp')
  );
}

export interface McpToolDefinition {
  name: string;
  scope: McpScope;
  /** PA-137: further scopes that also offer this tool (`upload_attachment`
      serves both `sessions` and `planner`). Any one is enough. */
  alsoScopes?: readonly McpScope[];
  title: string;
  description: string;
  input: z.ZodRawShape;
  readOnly: boolean;
  destructive?: boolean;
  handler: (deps: McpToolDeps, ctx: McpToolContext, args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Pre-validates an optional `outputPath` for MCP `generate_image` BEFORE any
 * billable image API call runs, verifying that the nearest existing ancestor
 * resolves inside a registered project workspace via `fs.realpath` + `path.relative`.
 */
async function preflightMcpImageOutputPath(
  deps: McpToolDeps,
  rawOutputPath: string,
): Promise<{ canonicalAncestor: string; missingSegments: string[]; rawBase: string }> {
  const trimmed = rawOutputPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('outputPath must be a non-empty path without NUL bytes.');
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error('outputPath must be an absolute path inside an added project folder.');
  }
  const normalized = path.resolve(trimmed);
  const rawBase = path.basename(normalized);
  if (!rawBase || rawBase === '.' || rawBase === '..') {
    throw new Error('outputPath must name a file inside an added project folder.');
  }
  const parentDir = path.dirname(normalized);
  let cursor = parentDir;
  const missingSegments: string[] = [];
  while (true) {
    try {
      await fs.lstat(cursor);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`Cannot inspect outputPath parent: ${(err as Error).message}`);
      }
      const next = path.dirname(cursor);
      if (next === cursor) break;
      const seg = path.basename(cursor);
      if (!seg || seg === '.' || seg === '..') {
        throw new Error('outputPath contains an invalid directory segment.');
      }
      missingSegments.unshift(seg);
      cursor = next;
    }
  }
  const canonicalAncestor = await deps.pocket.workspaces.resolveWorkspacePath(cursor);
  if (missingSegments.length === 0) {
    try {
      const existing = await fs.lstat(path.join(canonicalAncestor, rawBase));
      if (existing.isSymbolicLink()) {
        throw new Error('Refusing to overwrite a symbolic link at outputPath.');
      }
      if (existing.isDirectory()) {
        throw new Error('outputPath points to an existing directory; provide a file path.');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return { canonicalAncestor, missingSegments, rawBase };
}

async function writeMcpGeneratedImage(
  deps: McpToolDeps,
  preflight: { canonicalAncestor: string; missingSegments: string[]; rawBase: string },
  ext: 'png' | 'jpg' | 'webp',
  bytes: Buffer,
): Promise<string> {
  const targetDir =
    preflight.missingSegments.length > 0
      ? path.join(preflight.canonicalAncestor, ...preflight.missingSegments)
      : preflight.canonicalAncestor;
  if (preflight.missingSegments.length > 0) {
    await fs.mkdir(targetDir, { recursive: true });
  }
  const canonicalDir = await deps.pocket.workspaces.resolveWorkspacePath(targetDir);
  const finalBase = /\.(?:png|jpe?g|webp)$/i.test(preflight.rawBase)
    ? preflight.rawBase
    : `${preflight.rawBase}.${ext}`;
  const targetPath = path.join(canonicalDir, finalBase);
  try {
    const existing = await fs.lstat(targetPath);
    if (existing.isSymbolicLink()) {
      throw new Error('Refusing to overwrite a symbolic link at outputPath.');
    }
    if (existing.isDirectory()) {
      throw new Error('outputPath points to an existing directory; provide a file path.');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await fs.writeFile(targetPath, bytes);
  return targetPath;
}

/**
 * Reads and validates an existing raster image inside an added project workspace
 * for MCP `edit_image` BEFORE invoking any billable image API.
 */
async function readMcpWorkspaceImageFile(
  deps: McpToolDeps,
  rawFilePath: string,
  fieldLabel: string,
): Promise<{
  canonicalPath: string;
  bytes: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  fileName: string;
}> {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`${fieldLabel} must be a non-empty path without NUL bytes.`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`${fieldLabel} must be an absolute path inside an added project folder.`);
  }
  const normalized = path.resolve(trimmed);
  let realFile: string;
  try {
    realFile = await fs.realpath(normalized);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`${fieldLabel} does not exist: ${trimmed}`);
    }
    throw new Error(`Cannot access ${fieldLabel}: ${(err as Error).message}`);
  }
  // Verify the resolved parent directory is inside a configured workspace root.
  await deps.pocket.workspaces.resolveWorkspacePath(path.dirname(realFile));
  const stat = await fs.stat(realFile);
  if (!stat.isFile()) {
    throw new Error(`${fieldLabel} must be a regular image file.`);
  }
  if (stat.size === 0 || stat.size > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(`${fieldLabel} size (${stat.size} bytes) is empty or exceeds the 10 MB limit.`);
  }
  const bytes = await fs.readFile(realFile);
  const extHint = path.extname(realFile).toLowerCase();
  const fallbackMime =
    extHint === '.jpg' || extHint === '.jpeg'
      ? 'image/jpeg'
      : extHint === '.webp'
        ? 'image/webp'
        : 'image/png';
  const detected = detectRasterImageFormat(bytes, fallbackMime);
  return {
    canonicalPath: realFile,
    bytes,
    mimeType: detected.mimeType,
    fileName: path.basename(realFile),
  };
}

const MAX_TEXT = 20_000;

/** PA-137 / PA-192: whether a principal holding `scopes` (and optional tool allowlist) may use `tool`. */
export function toolAllowed(
  tool: McpToolDefinition,
  scopes: Iterable<McpScope>,
  allowedTools?: readonly string[] | null,
): boolean {
  const held = new Set(scopes);
  const scopeOk = held.has(tool.scope) || (tool.alsoScopes ?? []).some((s) => held.has(s));
  if (!scopeOk) return false;
  if (allowedTools != null && !allowedTools.includes(tool.name)) return false;
  return true;
}

/** PA-137: base64 of `MAX_MCP_ATTACHMENT_BYTES`, the longest `dataBase64` accepted. */
const MAX_MCP_ATTACHMENT_BASE64 = Math.ceil(MAX_MCP_ATTACHMENT_BYTES / 3) * 4;

const attachmentsInput = AttachmentIdList.optional().describe(
  `Up to ${MAX_ATTACHMENTS_PER_PROMPT} attachment ids from upload_attachment. Each is single-use and only this client's.`,
);

function attachmentIds(args: Record<string, unknown>): string[] {
  return Array.isArray(args.attachments) ? (args.attachments as string[]) : [];
}
const sessionId = z.string().min(1).max(200).describe('A session id from list_sessions.');
const chatId = z.string().min(1).max(200).describe('A Pocket Agent chat id from list_pocket_chats.');
const limit = (max: number, def: number) =>
  z.number().int().min(1).max(max).optional().describe(`Maximum results (default ${def}, max ${max}).`);
const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_SECONDS)
  .optional()
  .describe(
    `How long to wait for the turn to finish, in seconds (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}). ` +
      'The timeout ends the wait, never the turn: call wait_for_turn again to keep waiting.',
  );

/** Narrow a session to what a caller needs, never more. */
function sessionView(info: SessionInfo, deps: McpToolDeps): Record<string, unknown> {
  const owner = readMcpOwnedWork(deps.pocket.db, 'session', info.id);
  return {
    id: info.id,
    title: info.title,
    agent: info.agent,
    agentDisplayName: info.agentDisplayName,
    transport: info.transport,
    status: info.status,
    cwd: info.cwd,
    conversationId: info.agentSessionId,
    busy: info.busy,
    busySince: info.busySince,
    createdAt: info.createdAt,
    lastActivityAt: info.lastActivityAt,
    skipPermissionsEnabled: info.skipPermissionsEnabled,
    providerDisclosure: info.providerDisclosure ?? null,
    approvalDisclosure: info.approvalDisclosure ?? null,
    ...(info.backgroundCommands && info.backgroundCommands.length > 0
      ? { backgroundCommands: info.backgroundCommands }
      : {}),
    ...(info.agentMode ? { agentMode: info.agentMode } : {}),
    ...(info.notesMcpAttached ? { notesMcpAttached: true } : {}),
    ...(info.browserMcpAttached ? { browserMcpAttached: true } : {}),
    ...(info.desktopMcpAttached ? { desktopMcpAttached: true } : {}),
    holderMode: info.holderMode ?? (info.holderProcessId ? 'held' : 'direct'),
    holderProcessId: info.holderProcessId ?? null,
    holderDirectReason: info.holderDirectReason ?? null,
    ...(info.resuming ? { resuming: true, resumingReason: info.resumingReason ?? null } : {}),
    startedByMcpClient: owner?.client_label ?? null,
  };
}

function agentView(agent: AgentInfo): Record<string, unknown> {
  return {
    id: agent.id,
    displayName: agent.displayName,
    description: agent.description,
    available: agent.available,
    setupState: agent.setupState,
    installedVersion: agent.installedVersion,
    latestVersion: agent.latestVersion,
    hasUpdate: agent.hasUpdate,
    resolvedPath: agent.resolvedPath,
    officialInstall: agent.officialInstall,
    otherCopies: agent.otherCopies,
    transports: agent.transports,
    structured: agent.transports.includes('structured'),
    defaultModel: agent.defaultModel,
    models: (agent.staticModels.length > 0 ? agent.staticModels : agent.cachedModels).map((m) => m.value ?? m),
    providerDisclosure: agent.providerDisclosure,
    approvalDisclosure: agent.approvalDisclosure ?? null,
  };
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function trimProject(project: ProjectInfo, maxChats: number): Record<string, unknown> {
  const chats = project.chats.slice(0, maxChats);
  return {
    cwd: project.cwd,
    name: project.name,
    gitBranch: project.gitBranch,
    chats: chats.map((c) => ({
      id: c.id,
      sessionId: c.sessionId,
      conversationId: c.conversationId,
      title: c.title,
      agent: c.agent,
      status: c.status,
      live: c.live,
      updatedAt: c.updatedAt,
      startedBy: c.cronJobId ? 'cron' : c.webhookId ? 'webhook' : c.plannerChatId ? 'pocket-agent' : c.mcpClient ? `mcp:${c.mcpClient}` : 'human',
    })),
    moreChats: Math.max(0, project.chats.length - chats.length),
    worktrees: project.worktrees.map((w) => ({ cwd: w.cwd, name: w.name, gitBranch: w.gitBranch, chats: w.chats.length })),
    cronJobs: project.cronJobs.map((j) => ({ id: j.id, name: j.name, enabled: j.enabled })),
    queued: project.queued ?? [],
  };
}

function eventsText(events: Parameters<typeof summarizeEvents>[0], maxChars: number, tail: boolean): string {
  if (events.length === 0) return '(no transcript yet)';
  const text = summarizeEvents(events);
  return tail ? truncateTail(text, maxChars) : truncate(text, maxChars);
}

async function waitWithProgress(
  ctx: McpToolContext,
  run: (opts: { signal: AbortSignal; onProgress: (ms: number) => void }) => Promise<TurnResult>,
): Promise<TurnResult> {
  return run({ signal: ctx.signal, onProgress: (ms) => ctx.progress('Waiting for the turn to finish…', ms) });
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  // ---- read ----------------------------------------------------------------
  {
    name: 'get_host_info',
    scope: 'read',
    title: 'Host info',
    description: 'Which PocketAgent machine this is: name, version, running sessions, and the scopes your token holds.',
    input: {},
    readOnly: true,
    async handler(deps, ctx) {
      return {
        host: deps.pocket.projects.host(),
        mcpEndpoint: MCP_SERVER_PATH,
        protocol: { era: ctx.era, version: ctx.protocolVersion },
        client: { label: ctx.principal.label, scopes: ctx.principal.scopes },
        liveSessionsStartedByYou: deps.work.liveSessionsFor(ctx.principal.id),
      };
    },
  },
  {
    name: 'get_capabilities',
    scope: 'read',
    title: 'Host capabilities',
    description:
      'What this PocketAgent machine can do: platform/arch/OS version, hardware (CPU, RAM incl. cgroup limits, GPUs/VRAM), ' +
      'operator description and tags, coding agents with setupState, notable executables on disk, project folders (with git origin URL), ' +
      'and Pocket Agents (identity prompt, enabled tools, skills). Same HostCapabilities card as GET /api/capabilities.',
    input: {},
    readOnly: true,
    async handler(deps, ctx) {
      return deps.api.call<HostCapabilities>(ctx.principal, 'GET', '/api/capabilities');
    },
  },
  {
    name: 'list_agents',
    scope: 'read',
    title: 'List coding agents',
    description:
      'Coding agents installed on this machine (claude, codex, opencode, …) with readiness (setupState). ' +
      'Only agents with a structured transport can be started over MCP.',
    input: {},
    readOnly: true,
    async handler(deps, ctx) {
      const agents = await deps.api.call<AgentInfo[] | { agents: AgentInfo[] }>(ctx.principal, 'GET', '/api/agents');
      const list = Array.isArray(agents) ? agents : agents.agents;
      return { agents: list.map(agentView) };
    },
  },
  {
    name: 'list_workspaces',
    scope: 'read',
    title: 'List project folders',
    description: 'Project folders added to PocketAgent. Sessions can only run inside one of these (or a folder below one).',
    input: {},
    readOnly: true,
    async handler(deps) {
      return { workspaces: await deps.pocket.workspaces.list() };
    },
  },
  {
    name: 'list_projects',
    scope: 'read',
    title: 'List projects and chats',
    description:
      'The home screen: each project directory with its chats (live and finished), worktrees, scheduled jobs and queued work.',
    input: {
      cwd: z.string().max(4096).optional().describe('Only projects at or below this directory.'),
      maxChatsPerProject: limit(200, 20),
    },
    readOnly: true,
    async handler(deps, ctx, args) {
      const res = await deps.api.call<{ projects: ProjectInfo[]; shells: unknown[] }>(ctx.principal, 'GET', '/api/projects');
      const cwd = typeof args.cwd === 'string' ? path.resolve(args.cwd) : null;
      const max = (args.maxChatsPerProject as number | undefined) ?? 20;
      const projects = res.projects.filter((p) => cwd === null || within(cwd, p.cwd) || within(p.cwd, cwd));
      return { projects: projects.map((p) => trimProject(p, max)) };
    },
  },
  {
    name: 'list_sessions',
    scope: 'read',
    title: 'List sessions',
    description: 'Coding-agent sessions, most recent first.',
    input: {
      status: z.enum(['live', 'finished', 'all']).optional().describe('Default "all".'),
      agent: z.string().max(200).optional(),
      cwd: z.string().max(4096).optional().describe('Only sessions at or below this directory.'),
      limit: limit(200, 50),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const status = (args.status as string | undefined) ?? 'all';
      const cwd = typeof args.cwd === 'string' ? path.resolve(args.cwd) : null;
      const max = (args.limit as number | undefined) ?? 50;
      const list = deps.pocket.sessions
        .list(500)
        .filter((s) => {
          const live = s.status === 'starting' || s.status === 'running';
          if (status === 'live' && !live) return false;
          if (status === 'finished' && live) return false;
          if (typeof args.agent === 'string' && s.agent !== args.agent) return false;
          if (cwd !== null && !within(cwd, s.cwd)) return false;
          return true;
        })
        .slice(0, max);
      return { sessions: list.map((s) => sessionView(s, deps)) };
    },
  },
  {
    name: 'get_session',
    scope: 'read',
    title: 'Get a session',
    description: 'One session: status, whether it is mid-turn, pending approvals and queued prompts.',
    input: { sessionId },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const id = String(args.sessionId);
      const info = deps.pocket.sessions.find(id);
      if (!info) throw new Error(`No session ${id}.`);
      const live = deps.pocket.sessions.get(id);
      const pending =
        live && live.transport === 'structured'
          ? (live as StructuredLikeSession).pendingPermissions().map((p) => ({ toolName: p.toolName, title: p.title }))
          : [];
      return {
        session: sessionView(info, deps),
        pendingApprovals: pending,
        queuedPrompts: deps.pocket.promptQueue.forSession(id).length,
      };
    },
  },
  {
    name: 'read_session_history',
    scope: 'read',
    title: 'Read a session transcript',
    description: 'A readable transcript of a session (prompts, replies, tool calls and results), newest content kept.',
    input: {
      sessionId,
      maxChars: z.number().int().min(500).max(100_000).optional().describe('Default 20000.'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const id = String(args.sessionId);
      if (!deps.pocket.sessions.find(id)) throw new Error(`No session ${id}.`);
      const { events, conversationId } = await deps.work.sessionEvents(id);
      return {
        sessionId: id,
        conversationId,
        transcript: eventsText(events, (args.maxChars as number | undefined) ?? MAX_TEXT, true),
      };
    },
  },
  {
    name: 'list_conversations',
    scope: 'read',
    title: 'List Claude conversations on disk',
    description: 'Finished Claude Code conversations inside project folders, resumable with start_session(resumeConversationId).',
    input: { limit: limit(200, 40) },
    readOnly: true,
    async handler(deps, _ctx, args) {
      return { conversations: await deps.pocket.conversations.list((args.limit as number | undefined) ?? 40) };
    },
  },
  {
    name: 'read_conversation',
    scope: 'read',
    title: 'Read a conversation',
    description: 'Read a Claude Code conversation straight off disk. Starts no agent process.',
    input: {
      conversationId: z.string().min(1).max(200),
      maxChars: z.number().int().min(500).max(100_000).optional(),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const info = await deps.pocket.conversations.find(String(args.conversationId));
      if (!info) throw new Error('No such conversation.');
      const events = await deps.pocket.conversations.historyForConversation(info);
      return {
        conversation: info,
        transcript: eventsText(events, (args.maxChars as number | undefined) ?? MAX_TEXT, true),
      };
    },
  },
  {
    name: 'list_pocket_agents',
    scope: 'read',
    title: 'List Pocket Agents',
    description: 'Pocket Agents (planner agents) configured on this machine.',
    input: {},
    readOnly: true,
    async handler(deps) {
      return {
        pocketAgents: deps.pocket.plannerWorkspaces.list().map((w) => ({
          id: w.id,
          name: w.name,
          defaultModelId: w.defaultModelId ?? null,
          liveProvider: w.liveProvider,
        })),
      };
    },
  },
  {
    name: 'list_pocket_chats',
    scope: 'read',
    title: 'List Pocket Agent chats',
    description: 'Pocket Agent chats, optionally for one agent.',
    input: { workspaceId: z.string().max(200).optional().describe('A Pocket Agent id from list_pocket_agents.'), limit: limit(200, 50) },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const chats = deps.pocket.plannerChats
        .list(typeof args.workspaceId === 'string' ? args.workspaceId : undefined)
        .slice(0, (args.limit as number | undefined) ?? 50);
      return {
        chats: chats.map((c) => ({
          id: c.id,
          title: c.title,
          workspaceId: c.workspaceId,
          busy: c.busy,
          lastActivityAt: c.lastActivityAt,
          createdByMcpClient: readMcpOwnedWork(deps.pocket.db, 'planner_chat', c.id)?.client_label ?? null,
        })),
      };
    },
  },
  {
    name: 'read_pocket_chat',
    scope: 'read',
    title: 'Read a Pocket Agent chat',
    description: 'A readable transcript of a Pocket Agent chat.',
    input: { chatId, maxChars: z.number().int().min(500).max(100_000).optional() },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const id = String(args.chatId);
      const chat = deps.pocket.plannerChats.get(id);
      if (!chat) throw new Error(`No Pocket Agent chat ${id}.`);
      const events = await deps.pocket.plannerChats.history(id);
      return {
        chat: { id: chat.id, title: chat.title, workspaceId: chat.workspaceId, busy: chat.busy },
        transcript: eventsText(events, (args.maxChars as number | undefined) ?? MAX_TEXT, true),
      };
    },
  },
  {
    name: 'search_transcripts',
    scope: 'read',
    title: 'Search past chat transcripts',
    description:
      'Search across previous coding-agent sessions (claude, agy, codex, opencode, pi) and Pocket Agent chats ' +
      'on this machine (FTS5 keyword search + optional opt-in semantic embeddings). Strictly read-only: enforces ' +
      'project folder containment for coding-agent hits, excludes hidden chats and PTY/shell buffers, and wraps ' +
      'all untrusted transcript free-text (snippet, title, toolSummary, workspaceLabel, plannerWorkspaceName) in ' +
      'nonce-guarded untrusted-data fences.',
    input: {
      query: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('Natural-language or keyword search query across past chats.'),
      kind: TranscriptSearchKindFilter.optional().describe(
        'Optional source kind filter: "all" (default), "coding" (coding agents), or "planner" (Pocket Agent chats).',
      ),
      agents: z
        .array(z.string().trim().min(1).max(120))
        .max(20)
        .optional()
        .describe('Optional list of agent ids (e.g. ["claude", "codex", "agy", "opencode", "pi", "planner"]).'),
      cwd: z
        .string()
        .trim()
        .min(1)
        .max(2048)
        .optional()
        .describe('Optional project folder path inside an added workspace root to scope coding-agent results.'),
      plannerWorkspaceId: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('Optional Pocket Agent workspace id from list_pocket_agents.'),
      dateFrom: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Optional inclusive start timestamp in epoch milliseconds.'),
      dateTo: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Optional inclusive end timestamp in epoch milliseconds.'),
      sort: TranscriptSearchSort.optional().describe(
        'Sort order: "relevance" (default) or "recent" (newest first).',
      ),
      limit: limit(30, 10),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const res = await deps.pocket.transcriptSearch.search({
        query: String(args.query),
        ...(typeof args.kind === 'string'
          ? { kind: args.kind as z.infer<typeof TranscriptSearchKindFilter> }
          : {}),
        ...(Array.isArray(args.agents) ? { agents: args.agents.map((a) => String(a)) } : {}),
        ...(typeof args.cwd === 'string' && args.cwd.trim() ? { cwd: args.cwd.trim() } : {}),
        ...(typeof args.plannerWorkspaceId === 'string' && args.plannerWorkspaceId.trim()
          ? { plannerWorkspaceId: args.plannerWorkspaceId.trim() }
          : {}),
        ...(typeof args.dateFrom === 'number' ? { dateFrom: args.dateFrom } : {}),
        ...(typeof args.dateTo === 'number' ? { dateTo: args.dateTo } : {}),
        includeHidden: false,
        sort: (args.sort as z.infer<typeof TranscriptSearchSort> | undefined) ?? 'relevance',
        groupByChat: true,
        limit: (args.limit as number | undefined) ?? 10,
      });

      const fenceLabel = (prefix: string, id: string): string =>
        `${prefix}:${id}`.replace(/[\r\n]+/g, ' ');

      return {
        query: res.query,
        mode: res.mode,
        degradedReason: res.degradedReason ? sanitizeUntrustedText(res.degradedReason) : null,
        hits: res.hits.map((hit, idx) => ({
          sourceKey: hit.sourceKey,
          kind: hit.kind,
          agent: hit.agent,
          agentDisplayName: sanitizeUntrustedText(hit.agentDisplayName),
          title: wrapUntrustedFileFence(
            fenceLabel('transcript-title', hit.sourceKey),
            hit.title,
            `mcp-search-transcripts-title:${hit.sourceKey}:${hit.turnIndex}:${idx}:${res.query}`,
          ),
          sessionId: hit.sessionId,
          conversationId: hit.conversationId,
          plannerChatId: hit.plannerChatId,
          plannerWorkspaceId: hit.plannerWorkspaceId,
          plannerWorkspaceName: hit.plannerWorkspaceName
            ? wrapUntrustedFileFence(
                fenceLabel('transcript-pa-workspace', hit.sourceKey),
                hit.plannerWorkspaceName,
                `mcp-search-transcripts-pa-ws:${hit.sourceKey}:${hit.turnIndex}:${idx}`,
              )
            : null,
          cwd: hit.cwd,
          workspaceLabel: hit.workspaceLabel
            ? wrapUntrustedFileFence(
                fenceLabel('transcript-workspace', hit.sourceKey),
                hit.workspaceLabel,
                `mcp-search-transcripts-ws:${hit.sourceKey}:${hit.turnIndex}:${idx}`,
              )
            : null,
          gitBranch: hit.gitBranch ? sanitizeUntrustedText(hit.gitBranch) : null,
          live: hit.live,
          turnIndex: hit.turnIndex,
          eventId: hit.eventId,
          turnAt: hit.turnAt,
          updatedAt: hit.updatedAt,
          snippet: wrapUntrustedFileFence(
            fenceLabel('transcript', `${hit.sourceKey}:turn-${hit.turnIndex}`),
            hit.snippet,
            `mcp-search-transcripts-snippet:${hit.sourceKey}:${hit.turnIndex}:${idx}:${res.query}`,
          ),
          toolSummary: hit.toolSummary
            ? wrapUntrustedFileFence(
                fenceLabel('transcript-tools', `${hit.sourceKey}:turn-${hit.turnIndex}`),
                hit.toolSummary,
                `mcp-search-transcripts-tools:${hit.sourceKey}:${hit.turnIndex}:${idx}`,
              )
            : null,
          score: hit.score,
          matchType: hit.matchType,
          additionalMatches: hit.additionalMatches,
        })),
      };
    },
  },
  {
    name: 'list_cron_jobs',
    scope: 'read',
    title: 'List scheduled jobs',
    description: 'Scheduled (cron) jobs. Read-only over MCP.',
    input: {},
    readOnly: true,
    async handler(deps) {
      return { jobs: deps.pocket.cron.list().map((row) => deps.pocket.cron.toJob(row)) };
    },
  },
  {
    name: 'list_cron_runs',
    scope: 'read',
    title: 'List scheduled-job runs',
    description: 'Recent runs of scheduled jobs, optionally for one job.',
    input: { jobId: z.string().max(200).optional(), limit: limit(200, 50) },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const rows = deps.pocket.cron.runs({
        ...(typeof args.jobId === 'string' ? { jobId: args.jobId } : {}),
        limit: (args.limit as number | undefined) ?? 50,
      });
      return { runs: rows.map((row) => deps.pocket.cron.toRun(row)) };
    },
  },
  {
    name: 'list_webhooks',
    scope: 'read',
    title: 'List inbound webhooks',
    description: 'Inbound webhooks (Jira, Bamboo). Read-only; secrets are never returned.',
    input: {},
    readOnly: true,
    async handler(deps) {
      return { webhooks: deps.pocket.webhooks.list().map((row) => deps.pocket.webhooks.toWebhook(row)) };
    },
  },
  {
    name: 'list_webhook_deliveries',
    scope: 'read',
    title: 'List webhook deliveries',
    description: 'Recent webhook deliveries and what each one did.',
    input: { webhookId: z.string().max(200).optional(), limit: limit(200, 50) },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const rows = deps.pocket.webhooks.deliveries({
        ...(typeof args.webhookId === 'string' ? { webhookId: args.webhookId } : {}),
        limit: (args.limit as number | undefined) ?? 50,
      });
      return { deliveries: rows.map((row) => deps.pocket.webhooks.toDelivery(row)) };
    },
  },
  {
    name: 'get_usage',
    scope: 'read',
    title: 'Agent usage and rate limits',
    description: 'Each agent provider’s current usage and rate-limit window, to decide whether to start more work now.',
    input: {},
    readOnly: true,
    async handler(deps) {
      return { usage: await deps.pocket.usage.list() };
    },
  },
  {
    name: 'list_worktrees',
    scope: 'read',
    title: 'List worktrees',
    description: 'Git worktrees of one project folder, as the home screen groups them.',
    input: { cwd: z.string().min(1).max(4096).describe('The project folder.') },
    readOnly: true,
    async handler(deps, ctx, args) {
      const cwd = path.resolve(String(args.cwd));
      const res = await deps.api.call<{ projects: ProjectInfo[] }>(ctx.principal, 'GET', '/api/projects');
      const project = res.projects.find((p) => p.cwd === cwd);
      if (!project) throw new Error(`No project at ${cwd}.`);
      return { worktrees: project.worktrees.map((w) => ({ cwd: w.cwd, name: w.name, gitBranch: w.gitBranch, chats: w.chats.length })) };
    },
  },
  {
    name: 'list_pending_approvals',
    scope: 'read',
    title: 'List pending approvals',
    description:
      'Tool calls waiting for a human to approve, across every live session. Read-only: MCP clients can see an ' +
      'approval but can never answer one — a person answers in PocketAgent.',
    input: {},
    readOnly: true,
    async handler(deps) {
      const approvals: Record<string, unknown>[] = [];
      for (const info of deps.pocket.sessions.list(500)) {
        const live = deps.pocket.sessions.get(info.id);
        if (!live || live.transport !== 'structured') continue;
        for (const p of (live as StructuredLikeSession).pendingPermissions()) {
          approvals.push({ sessionId: info.id, sessionTitle: info.title, toolName: p.toolName, title: p.title, filePath: p.filePath });
        }
      }
      // PA-178: a Pocket Agent waiting for a person to operate its browser.
      // Listed so a client can see why a turn is not moving; never answerable
      // here, and nothing in this catalog reaches the browser itself.
      const browserHelp = deps.pocket.plannerChats.pendingBrowserHelp().map((p) => ({
        chatId: p.chatId,
        chatTitle: p.chatTitle,
        browserId: p.browserId,
        reason: p.reason,
        deepLink: `/#/browser/${p.browserId}`,
      }));
      return { approvals, browserHelp };
    },
  },
  {
    name: 'get_session_diff',
    scope: 'read',
    title: 'Diff of a session’s working tree',
    description: 'git status and diff (against HEAD) of the directory a session works in — what it changed.',
    input: { sessionId, maxChars: z.number().int().min(500).max(200_000).optional().describe('Default 40000.') },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const id = String(args.sessionId);
      const info = deps.pocket.sessions.find(id);
      if (!info) throw new Error(`No session ${id}.`);
      // Re-validated, never trusted from the row: a folder can leave the
      // workspace list long after the session ran in it.
      const cwd = await deps.pocket.workspaces.resolveWorkspacePath(info.cwd);
      const git = async (gitArgs: string[]): Promise<string> => {
        try {
          const { stdout } = await execSafeGit(['-C', cwd, ...gitArgs], {
            timeout: 20_000,
            maxBuffer: 16 * 1024 * 1024,
          });
          return stdout;
        } catch (err) {
          throw new Error(`git ${gitArgs[0]} failed: ${(err as Error).message.split('\n')[0]}`);
        }
      };
      const status = await git(['status', '--porcelain=v1', '--branch']);
      const diff = await git(['diff', 'HEAD', '--no-color', '--no-ext-diff']);
      const max = (args.maxChars as number | undefined) ?? 40_000;
      return { cwd, status, diff: truncate(diff, max) };
    },
  },
  {
    name: 'get_drain_state',
    scope: 'read',
    title: 'Drain state (who is mid-turn)',
    description:
      'Read-only drain snapshot (GET /api/admin/drain-state): whether supervisor restart is supported and every ' +
      'live session or Pocket Agent chat currently mid-turn or waiting on an approval.',
    input: {},
    readOnly: true,
    async handler(deps, ctx) {
      return deps.api.call(ctx.principal, 'GET', '/api/admin/drain-state');
    },
  },
  {
    name: 'get_attention_snapshot',
    scope: 'read',
    title: 'Attention snapshot',
    description:
      'Read-only snapshot of items needing operator attention on this host: pending approvals (coding sessions ' +
      'and Pocket Agent chats), failed or throttled webhook deliveries, queued work waiting on a working tree, ' +
      'and failed scheduled-job runs.',
    input: {},
    readOnly: true,
    async handler(deps) {
      const pendingApprovals: Record<string, unknown>[] = [];
      for (const info of deps.pocket.sessions.list(500)) {
        const live = deps.pocket.sessions.get(info.id);
        if (!live || live.transport !== 'structured') continue;
        for (const p of (live as StructuredLikeSession).pendingPermissions()) {
          pendingApprovals.push({
            kind: 'session',
            sessionId: info.id,
            sessionTitle: info.title,
            cwd: info.cwd,
            toolName: p.toolName,
            title: p.title,
            filePath: p.filePath ?? null,
          });
        }
      }
      const browserHelp = deps.pocket.plannerChats.pendingBrowserHelp();
      const helpChats = new Set(browserHelp.map((p) => p.chatId));
      for (const p of browserHelp) {
        pendingApprovals.push({
          kind: 'browser_help',
          chatId: p.chatId,
          workspaceId: p.workspaceId,
          title: p.chatTitle,
          reason: p.reason,
          deepLink: `/#/browser/${p.browserId}`,
        });
      }
      for (const turn of deps.pocket.plannerChats.inFlightTurns()) {
        if (turn.reason !== 'awaiting_approval') continue;
        // PA-178: listed above as what it really is.
        if (helpChats.has(turn.chatId)) continue;
        const chat = deps.pocket.plannerChats.get(turn.chatId);
        pendingApprovals.push({
          kind: 'pocket_chat',
          chatId: turn.chatId,
          workspaceId: chat?.workspaceId ?? null,
          title: turn.title,
          workspaceName: turn.workspaceName,
        });
      }

      const webhookDeliveries = deps.pocket.webhooks
        .deliveries({ limit: 50 })
        .map((row) => deps.pocket.webhooks.toDelivery(row))
        .filter((d) => d.status === 'failed' || d.status === 'throttled');

      const queuedByTree = new Map<string, Record<string, unknown>[]>();
      for (const source of [deps.pocket.webhooks.queuedByTree(), deps.pocket.promptQueue.queuedByTree()]) {
        for (const [tree, items] of source) {
          const list = queuedByTree.get(tree) ?? [];
          for (const item of items) {
            list.push({ ...item, tree });
          }
          queuedByTree.set(tree, list);
        }
      }
      const queued: Record<string, unknown>[] = [];
      for (const [, list] of queuedByTree) {
        list.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
        queued.push(...list);
      }

      const failedCronRuns = deps.pocket.cron
        .runs({ limit: 50 })
        .map((row) => deps.pocket.cron.toRun(row))
        .filter((r) => r.status === 'failed');

      return {
        pendingApprovals,
        webhookDeliveries,
        queued,
        failedCronRuns,
      };
    },
  },
  // ---- notes vaults (PA-192, strictly read-only) ----------------------------
  {
    name: 'list_vaults',
    scope: 'read',
    title: 'List Notes vaults',
    description:
      'Notes vaults registered on this PocketAgent machine (id, name, path, indexing mode, git branch, and index status). ' +
      'Read-only: MCP never writes notes; agents write through their own approval-gated file tools.',
    input: {},
    readOnly: true,
    async handler(deps) {
      const vaults = await deps.pocket.notesVaults.listVaults();
      return {
        vaults: vaults.map((v) => ({
          id: v.id,
          name: v.name,
          path: v.path,
          workspaceLabel: v.workspaceLabel,
          indexMode: v.indexMode,
          indexStatus: v.indexStatus ?? null,
          isGitRepo: v.isGitRepo,
          gitBranch: v.gitBranch,
        })),
      };
    },
  },
  {
    name: 'search_notes',
    scope: 'read',
    title: 'Search notes across vaults',
    description:
      'Search across Notes vaults on this machine (FTS5 keyword search + optional per-vault semantic embeddings). ' +
      'Covers all vaults by default, or a named subset via vaults (vault names or ids), with optional path prefix ' +
      'and Obsidian tag filters. Each result carries vault id and label, path, heading location, normalized score [0,1], ' +
      'SHA-256 version, and a fenced untrusted-data snippet. Read-only: MCP never writes notes.',
    input: {
      query: z.string().trim().min(1).max(2000).describe('Natural-language or keyword search query.'),
      vaults: z
        .array(z.string().trim().min(1).max(200))
        .max(50)
        .optional()
        .describe('Optional subset of vault names or ids to search. Omit to search all vaults.'),
      path: z
        .string()
        .trim()
        .max(1024)
        .optional()
        .describe('Optional relative file or directory path prefix within each searched vault.'),
      tag: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe('Optional Obsidian tag filter (with or without leading #, e.g. "work" or "#project/alpha"). Matches frontmatter tags and inline #tags including nested subtags.'),
      limit: limit(50, 10),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const res = await deps.pocket.notesVaults.searchNotes({
        query: String(args.query),
        ...(Array.isArray(args.vaults) ? { vaults: args.vaults.map((v) => String(v)) } : {}),
        ...(typeof args.path === 'string' && args.path.trim() ? { path: args.path.trim() } : {}),
        ...(typeof args.tag === 'string' && args.tag.trim() ? { tag: args.tag.trim() } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      return {
        query: res.query,
        mode: res.mode,
        degradedReason: res.degradedReason,
        vaultsSearched: res.vaultsSearched,
        results: res.results.map((hit) => ({
          vaultId: hit.vaultId,
          vault: hit.vault,
          path: hit.path,
          kind: hit.kind,
          location: hit.location,
          matchType: hit.matchType,
          score: hit.score,
          version: hit.version,
          ordinal: hit.ordinal,
          snippet: wrapUntrustedFileFence(
            `note:${hit.vault}/${hit.path}`,
            hit.snippet,
            `mcp-search-notes:${hit.vaultId}:${hit.path}:${hit.ordinal}:${res.query}`,
          ),
          ...(hit.inkMatch
            ? {
                inkMatch: {
                  page: hit.inkMatch.page,
                  ...(hit.inkMatch.groupId ? { groupId: hit.inkMatch.groupId } : {}),
                  ...(hit.inkMatch.date ? { date: hit.inkMatch.date } : {}),
                  ...(hit.inkMatch.displayDate ? { displayDate: hit.inkMatch.displayDate } : {}),
                  ...(hit.inkMatch.context
                    ? {
                        context: wrapUntrustedFileFence(
                          `note-ink-context:${hit.vault}/${hit.path}:p${hit.inkMatch.page}`,
                          hit.inkMatch.context,
                          `mcp-search-notes-ink-ctx:${hit.vaultId}:${hit.path}:${hit.ordinal}`,
                        ),
                      }
                    : {}),
                  ...(hit.inkMatch.summary
                    ? {
                        summary: wrapUntrustedFileFence(
                          `note-ink-summary:${hit.vault}/${hit.path}:p${hit.inkMatch.page}`,
                          hit.inkMatch.summary,
                          `mcp-search-notes-ink-sum:${hit.vaultId}:${hit.path}:${hit.ordinal}`,
                        ),
                      }
                    : {}),
                },
              }
            : {}),
        })),
      };
    },
  },
  {
    name: 'get_backlinks',
    scope: 'read',
    title: 'Get backlinks for a note',
    description:
      'Return linked backlinks (wikilinks, embeds, markdown links, heading/block refs, frontmatter links) and ' +
      'unlinked mentions (matching the note title and frontmatter aliases) pointing to a note inside a Notes vault, ' +
      'with fenced context lines and source note versions. Read-only: MCP never writes or renames notes.',
    input: {
      vault: z.string().trim().min(1).max(200).describe('Vault id or name from list_vaults / search_notes.'),
      path: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .describe('Vault-relative path or Obsidian note name (e.g. "projects/roadmap.md" or "roadmap").'),
      includeUnlinked: z
        .boolean()
        .optional()
        .describe('Include unlinked mentions matching title and frontmatter aliases (default true).'),
      limit: limit(200, 50),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const vaultWs = deps.pocket.notesVaults.resolveVault(String(args.vault));
      const res = deps.pocket.notesLinks.getBacklinks(vaultWs.id, String(args.path), {
        includeUnlinked: args.includeUnlinked !== false,
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      return {
        vaultId: vaultWs.id,
        vault: vaultWs.name,
        targetPath: res.targetPath,
        targetTitle: res.targetTitle,
        aliases: res.aliases,
        linkedCount: res.linkedCount,
        linkedFileCount: res.linkedFileCount,
        unlinkedCount: res.unlinkedCount,
        unlinkedFileCount: res.unlinkedFileCount,
        linked: res.linked.map((group) => ({
          sourcePath: group.sourcePath,
          sourceTitle: group.sourceTitle,
          sourceVersion: group.sourceVersion,
          matches: group.matches.map((m, idx) => ({
            line: m.line,
            syntax: m.syntax,
            isEmbed: m.isEmbed,
            heading: m.heading,
            blockRef: m.blockRef,
            displayText: m.displayText,
            context: wrapUntrustedFileFence(
              `note:${vaultWs.name}/${group.sourcePath}:L${m.line}`,
              m.context,
              `mcp-backlink:${vaultWs.id}:${group.sourcePath}:${m.line}:${idx}`,
            ),
          })),
        })),
        unlinked: res.unlinked.map((group) => ({
          sourcePath: group.sourcePath,
          sourceTitle: group.sourceTitle,
          sourceVersion: group.sourceVersion,
          matches: group.matches.map((m, idx) => ({
            line: m.line,
            matchedTerm: m.matchedTerm,
            matchedText: m.matchedText,
            context: wrapUntrustedFileFence(
              `note:${vaultWs.name}/${group.sourcePath}:L${m.line}`,
              m.context,
              `mcp-unlinked:${vaultWs.id}:${group.sourcePath}:${m.line}:${idx}`,
            ),
          })),
        })),
      };
    },
  },
  {
    name: 'read_note',
    scope: 'read',
    title: 'Read a note from a vault',
    description:
      'Read a note\'s UTF-8 content and current SHA-256 version from a registered Notes vault. ' +
      'Content is wrapped in an untrusted-data fence. Read-only: MCP never writes notes; edit through your own gated file tools.',
    input: {
      vault: z.string().trim().min(1).max(200).describe('Vault id or name from list_vaults / search_notes.'),
      path: z.string().trim().min(1).max(1024).describe('Vault-relative path to the note (e.g. "projects/roadmap.md").'),
      maxChars: z.number().int().min(500).max(200_000).optional().describe('Maximum characters of note content to return (default 50000).'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const vaultWs = deps.pocket.notesVaults.resolveVault(String(args.vault));
      const doc = await deps.pocket.notesVaults.readNote(vaultWs.id, String(args.path));
      const maxChars = (args.maxChars as number | undefined) ?? 50_000;
      const truncated = doc.content.length > maxChars;
      const rawContent = truncated ? `${doc.content.slice(0, maxChars)}\n… [truncated]` : doc.content;
      return {
        vaultId: vaultWs.id,
        vault: vaultWs.name,
        path: doc.path,
        name: doc.name,
        version: doc.version,
        size: doc.size,
        mtimeMs: doc.mtimeMs,
        lastActor: doc.lastActor ?? null,
        lastUpdatedAt: doc.lastUpdatedAt ?? null,
        truncated,
        totalChars: doc.content.length,
        content: wrapUntrustedFileFence(
          `note:${vaultWs.name}/${doc.path}`,
          rawContent,
          `mcp-read-note:${vaultWs.id}:${doc.path}:${doc.version}`,
        ),
      };
    },
  },
  {
    name: 'query_tasks',
    scope: 'read',
    title: 'Query indexed tasks in a Notes vault',
    description:
      'Query Markdown tasks indexed from a Notes vault using Tasks plugin query syntax ' +
      '(not done, done, due/scheduled/start before/after/on date or today/tomorrow/yesterday/next week, ' +
      'has due date, no due date, path includes, tag includes, priority is, sort by due/priority/path, ' +
      'limit, group by path/due). Task text is wrapped in an untrusted-data fence, and unsupported query ' +
      'lines are reported explicitly. Read-only: MCP never toggles or edits tasks.',
    input: {
      vault: z.string().trim().min(1).max(200).describe('Vault id or name from list_vaults / search_notes.'),
      query: z
        .string()
        .max(4000)
        .optional()
        .describe(
          'Optional newline-separated Tasks query clauses (e.g. "not done\\ndue before next week\\nsort by due"). Omit to return all tasks.',
        ),
      limit: limit(200, 50),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const vaultWs = deps.pocket.notesVaults.resolveVault(String(args.vault));
      const rawQuery = typeof args.query === 'string' ? args.query : '';
      const defaultLimit = typeof args.limit === 'number' ? args.limit : 50;
      const res = deps.pocket.notesTasks.queryTasks(vaultWs.id, rawQuery, {
        defaultLimit,
        maxLimit: 200,
      });
      const fenceTask = (t: (typeof res.tasks)[number], idx: number) => ({
        path: t.path,
        line: t.line,
        statusChar: t.statusChar,
        status: t.status,
        fileVersion: t.fileVersion,
        due: t.due,
        scheduled: t.scheduled,
        start: t.start,
        created: t.created,
        completion: t.completion,
        cancelled: t.cancelled,
        priority: t.priority,
        tags: t.tags,
        blockId: t.blockId,
        repeat: t.repeat
          ? wrapUntrustedFileFence(
              `task-repeat:${vaultWs.name}/${t.path}:L${t.line}`,
              t.repeat,
              `mcp-task-repeat:${vaultWs.id}:${t.path}:${t.line}:${idx}`,
            )
          : null,
        text: wrapUntrustedFileFence(
          `task:${vaultWs.name}/${t.path}:L${t.line}`,
          t.text,
          `mcp-task:${vaultWs.id}:${t.path}:${t.line}:${idx}`,
        ),
      });
      return {
        vaultId: vaultWs.id,
        vault: vaultWs.name,
        query: res.query,
        today: res.today,
        total: res.total,
        truncated: res.truncated,
        unsupportedLines: res.unsupportedLines,
        groupBy: res.groupBy,
        tasks: res.tasks.map((t, idx) => fenceTask(t, idx)),
        ...(res.groups
          ? {
              groups: res.groups.map((g, gIdx) => ({
                key: g.key,
                label: g.label,
                tasks: g.tasks.map((t, idx) => fenceTask(t, gIdx * 1000 + idx)),
              })),
            }
          : {}),
      };
    },
  },
  {
    name: 'list_note_annotations',
    scope: 'read',
    title: 'List personal annotations in a Notes vault',
    description:
      'List personal non-destructive annotations (highlights, remarks, callouts) on a specific note or across a Notes vault, ' +
      'including id, note path, kind, callout style, title, body, quote, heading, source, and computed anchor status. ' +
      'All quote, title, and body text is wrapped in an untrusted-data fence. Read-only: MCP never creates, updates, or deletes annotations.',
    input: {
      vault: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('Vault id or name from list_vaults / search_notes. Optional when a single Notes vault is registered.'),
      path: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .optional()
        .describe('Optional vault-relative path to a Markdown note (e.g. "projects/roadmap.md"). Omit to list across the vault.'),
      kind: NoteAnnotationKind.optional().describe('Optional kind filter: highlight, remark, callout, or ink.'),
      limit: limit(200, 50),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      let vaultWs;
      if (typeof args.vault === 'string' && args.vault.trim()) {
        vaultWs = deps.pocket.notesVaults.resolveVault(args.vault.trim());
      } else {
        const allVaults = deps.pocket.docWorkspaces.list('notes');
        if (allVaults.length === 1) {
          vaultWs = allVaults[0]!;
        } else if (allVaults.length === 0) {
          throw new Error('No Notes vaults are registered on this host.');
        } else {
          throw new Error(
            `Multiple Notes vaults are registered (${allVaults.map((v) => `"${v.name}"`).join(', ')}). Pass "vault" to specify which vault to query.`,
          );
        }
      }

      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : null;
      const rawKind = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : null;
      const maxItems = typeof args.limit === 'number' ? args.limit : 50;
      const res = deps.pocket.noteAnnotations.listDetailed(vaultWs.id, {
        ...(rawPath ? { path: rawPath } : {}),
        ...(rawKind ? { kind: rawKind } : {}),
        limit: maxItems,
      });

      return {
        vaultId: vaultWs.id,
        vault: vaultWs.name,
        path: res.notePath,
        sidecarState: res.sidecarState,
        ...(res.sidecarError ? { sidecarError: res.sidecarError } : {}),
        annotations: res.entries.map((entry, idx) => {
          const ann = entry.annotation;
          return {
            id: ann.id,
            notePath: entry.notePath,
            kind: ann.kind,
            calloutStyle: ann.calloutStyle,
            displayMode: ann.displayMode,
            color: ann.color,
            matchAll: ann.matchAll,
            headingAnchor: ann.headingAnchor,
            source: ann.source,
            anchorStatus: entry.anchorStatus,
            updatedAt: ann.updatedAt,
            quote: wrapUntrustedFileFence(
              `annotation-quote:${vaultWs.name}/${entry.notePath}:${ann.id}`,
              ann.quote.exact,
              `mcp-ann-quote:${vaultWs.id}:${ann.id}:${idx}`,
            ),
            title: ann.title
              ? wrapUntrustedFileFence(
                  `annotation-title:${vaultWs.name}/${entry.notePath}:${ann.id}`,
                  ann.title,
                  `mcp-ann-title:${vaultWs.id}:${ann.id}:${idx}`,
                )
              : null,
            body: ann.body
              ? wrapUntrustedFileFence(
                  `annotation-body:${vaultWs.name}/${entry.notePath}:${ann.id}`,
                  ann.body,
                  `mcp-ann-body:${vaultWs.id}:${ann.id}:${idx}`,
                )
              : '',
          };
        }),
      };
    },
  },
  {
    name: 'get_vault_health',
    scope: 'read',
    title: 'Get derived Notes vault health diagnostics',
    description:
      'Query derived wiki & vault health diagnostics from the SQLite index (zero full-vault disk walk): ' +
      'orphans (0 inbound links, excluding index.md, log.md, WORKSPACE.md, roadmap.md), broken [[wikilinks]] ' +
      'grouped by target, dead ends (0 outbound links), stale notes (last_verified or mtime older than staleDays), ' +
      'uningested raw/ files (type: raw with ingested: false), top hubs, and aggregate stats. ' +
      'Untrusted titles, link targets, and URLs are wrapped in nonce fences. Read-only: MCP never modifies notes.',
    input: {
      vault: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('Vault id or name from list_vaults / search_notes. Optional when a single Notes vault is registered.'),
      prefix: z
        .string()
        .trim()
        .max(1024)
        .optional()
        .describe('Optional vault-relative folder prefix filter (e.g. "wiki").'),
      staleDays: z
        .number()
        .int()
        .min(1)
        .max(3650)
        .optional()
        .describe('Optional age threshold in days for staleNotes (defaults to vault.json knowledge.staleDays or 90).'),
      limit: limit(200, 50),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      let vaultWs;
      if (typeof args.vault === 'string' && args.vault.trim()) {
        vaultWs = deps.pocket.notesVaults.resolveVault(args.vault.trim());
      } else {
        const allVaults = deps.pocket.docWorkspaces.list('notes');
        if (allVaults.length === 1) {
          vaultWs = allVaults[0]!;
        } else if (allVaults.length === 0) {
          throw new Error('No Notes vaults are registered on this host.');
        } else {
          throw new Error(
            `Multiple Notes vaults are registered (${allVaults.map((v) => `"${v.name}"`).join(', ')}). Pass "vault" to specify which vault to query.`,
          );
        }
      }

      const res = deps.pocket.notesLinks.getVaultHealth(vaultWs.id, {
        ...(typeof args.prefix === 'string' && args.prefix.trim() ? { prefix: args.prefix.trim() } : {}),
        ...(typeof args.staleDays === 'number' ? { staleDays: args.staleDays } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      const safeVault = sanitizeUntrustedText(vaultWs.name);
      const fenceField = (label: string, value: string, seed: string): string =>
        wrapUntrustedFileFence(label, value, seed);

      return {
        vaultId: res.vaultId,
        vault: safeVault,
        prefix: res.prefix ? sanitizeUntrustedText(res.prefix) : null,
        staleDays: res.staleDays,
        limit: res.limit,
        generatedAt: res.generatedAt,
        stats: res.stats,
        orphans: res.orphans.map((o, idx) => ({
          path: sanitizeUntrustedText(o.path),
          title: fenceField(`note-title:${safeVault}/${o.path}`, o.title, `mcp-health-orphan:${vaultWs.id}:${o.path}:${idx}`),
          docType: o.docType ? sanitizeUntrustedText(o.docType) : null,
          mtimeMs: o.mtimeMs,
          outboundCount: o.outboundCount,
        })),
        unresolvedLinks: res.unresolvedLinks.map((u, idx) => ({
          target: fenceField(`unresolved-link:${safeVault}`, u.target, `mcp-health-unresolved:${vaultWs.id}:${idx}:${u.target}`),
          count: u.count,
          sources: u.sources.map((s) => sanitizeUntrustedText(s)),
        })),
        deadEnds: res.deadEnds.map((d, idx) => ({
          path: sanitizeUntrustedText(d.path),
          title: fenceField(`note-title:${safeVault}/${d.path}`, d.title, `mcp-health-deadend:${vaultWs.id}:${d.path}:${idx}`),
          docType: d.docType ? sanitizeUntrustedText(d.docType) : null,
          inboundCount: d.inboundCount,
          mtimeMs: d.mtimeMs,
        })),
        staleNotes: res.staleNotes.map((s, idx) => ({
          path: sanitizeUntrustedText(s.path),
          title: fenceField(`note-title:${safeVault}/${s.path}`, s.title, `mcp-health-stale:${vaultWs.id}:${s.path}:${idx}`),
          docType: s.docType ? sanitizeUntrustedText(s.docType) : null,
          lastVerified: s.lastVerified,
          mtimeMs: s.mtimeMs,
          ageDays: s.ageDays,
          basis: s.basis,
        })),
        uningestedRaw: res.uningestedRaw.map((r, idx) => ({
          path: sanitizeUntrustedText(r.path),
          title: fenceField(`note-title:${safeVault}/${r.path}`, r.title, `mcp-health-raw:${vaultWs.id}:${r.path}:${idx}`),
          sourceUrl: r.sourceUrl
            ? fenceField(`source-url:${safeVault}/${r.path}`, r.sourceUrl, `mcp-health-raw-url:${vaultWs.id}:${r.path}:${idx}`)
            : null,
          sourceTier: r.sourceTier ? sanitizeUntrustedText(r.sourceTier) : null,
          mtimeMs: r.mtimeMs,
        })),
        hubs: res.hubs.map((h, idx) => ({
          path: sanitizeUntrustedText(h.path),
          title: fenceField(`note-title:${safeVault}/${h.path}`, h.title, `mcp-health-hub:${vaultWs.id}:${h.path}:${idx}`),
          docType: h.docType ? sanitizeUntrustedText(h.docType) : null,
          inboundCount: h.inboundCount,
          outboundCount: h.outboundCount,
        })),
      };
    },
  },
  {
    name: 'get_learning_progress',
    scope: 'read',
    title: 'Get systematic learning progress for a Notes vault',
    description:
      'Query derived systematic learning progress from the SQLite index (zero full-vault disk walk): ' +
      'ordered curriculum tracks with lesson mastery (0..4), prerequisite DAG unlocking (met when prereq mastery >= 2), ' +
      'spaced-repetition due/overdue reviews (overdue first), unlocked next lessons, and optional noteContext ' +
      '(including Wiki <-> Curriculum bridges when path is supplied). Untrusted titles, tracks, and targets are ' +
      'wrapped in nonce fences. Read-only: MCP never modifies mastery or notes.',
    input: {
      vault: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('Vault id or name from list_vaults / search_notes. Optional when a single Notes vault is registered.'),
      path: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .optional()
        .describe('Optional vault-relative path or wikilink name to populate noteContext.'),
      asOf: IsoDateString.optional().describe('Optional reference ISO date (YYYY-MM-DD, defaults to today UTC).'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      let vaultWs;
      if (typeof args.vault === 'string' && args.vault.trim()) {
        vaultWs = deps.pocket.notesVaults.resolveVault(args.vault.trim());
      } else {
        const allVaults = deps.pocket.docWorkspaces.list('notes');
        if (allVaults.length === 1) {
          vaultWs = allVaults[0]!;
        } else if (allVaults.length === 0) {
          throw new Error('No Notes vaults are registered on this host.');
        } else {
          throw new Error(
            `Multiple Notes vaults are registered (${allVaults.map((v) => `"${v.name}"`).join(', ')}). Pass "vault" to specify which vault to query.`,
          );
        }
      }

      const res = deps.pocket.notesLinks.getLearningStatus(vaultWs.id, {
        ...(typeof args.path === 'string' && args.path.trim() ? { path: args.path.trim() } : {}),
        ...(typeof args.asOf === 'string' && args.asOf.trim() ? { asOf: args.asOf.trim() } : {}),
      });
      const safeVault = sanitizeUntrustedText(vaultWs.name);
      const fencePrereq = (p: (typeof res.tracks)[number]['lessons'][number]['prereqs'][number], seed: string) => ({
        target: wrapUntrustedFileFence(`prereq-target:${safeVault}`, p.target, `${seed}:target`),
        resolvedPath: p.resolvedPath ? sanitizeUntrustedText(p.resolvedPath) : null,
        title: wrapUntrustedFileFence(`note-title:${safeVault}`, p.title, `${seed}:title`),
        mastery: p.mastery,
        met: p.met,
      });
      const fenceLesson = (l: (typeof res.tracks)[number]['lessons'][number], seed: string) => ({
        path: sanitizeUntrustedText(l.path),
        title: wrapUntrustedFileFence(`note-title:${safeVault}/${l.path}`, l.title, `${seed}:title`),
        track: sanitizeUntrustedText(l.track),
        trackTitle: wrapUntrustedFileFence(`track-title:${safeVault}/${l.track}`, l.trackTitle, `${seed}:track`),
        order: l.order,
        mastery: l.mastery,
        lastReviewed: l.lastReviewed,
        nextReview: l.nextReview,
        due: l.due,
        overdueDays: l.overdueDays,
        unlocked: l.unlocked,
        prereqs: l.prereqs.map((p, pIdx) => fencePrereq(p, `${seed}:p${pIdx}`)),
      });
      const fenceLinkedNote = (
        n: NonNullable<typeof res.noteContext>['referencingPages'][number],
        seed: string,
      ) => ({
        path: sanitizeUntrustedText(n.path),
        title: wrapUntrustedFileFence(`note-title:${safeVault}/${n.path}`, n.title, seed),
        docType: n.docType ? sanitizeUntrustedText(n.docType) : null,
        lastVerified: n.lastVerified,
      });

      return {
        vaultId: res.vaultId,
        vault: safeVault,
        asOf: res.asOf,
        stats: res.stats,
        tracks: res.tracks.map((tr, tIdx) => ({
          track: sanitizeUntrustedText(tr.track),
          trackTitle: wrapUntrustedFileFence(
            `track-title:${safeVault}/${tr.track}`,
            tr.trackTitle,
            `mcp-learn-track:${vaultWs.id}:${tIdx}:${tr.track}`,
          ),
          total: tr.total,
          masteredCount: tr.masteredCount,
          inProgressCount: tr.inProgressCount,
          lessons: tr.lessons.map((l, lIdx) =>
            fenceLesson(l, `mcp-learn-lesson:${vaultWs.id}:${tIdx}:${lIdx}:${l.path}`),
          ),
        })),
        dueForReview: res.dueForReview.map((l, idx) =>
          fenceLesson(l, `mcp-learn-due:${vaultWs.id}:${idx}:${l.path}`),
        ),
        unlockedNext: res.unlockedNext.map((l, idx) =>
          fenceLesson(l, `mcp-learn-next:${vaultWs.id}:${idx}:${l.path}`),
        ),
        ...(res.noteContext
          ? {
              noteContext: {
                path: sanitizeUntrustedText(res.noteContext.path),
                title: wrapUntrustedFileFence(
                  `note-title:${safeVault}/${res.noteContext.path}`,
                  res.noteContext.title,
                  `mcp-learn-ctx:${vaultWs.id}:${res.noteContext.path}`,
                ),
                docType: res.noteContext.docType ? sanitizeUntrustedText(res.noteContext.docType) : null,
                track: res.noteContext.track ? sanitizeUntrustedText(res.noteContext.track) : null,
                trackTitle: res.noteContext.trackTitle
                  ? wrapUntrustedFileFence(
                      `track-title:${safeVault}/${res.noteContext.track ?? ''}`,
                      res.noteContext.trackTitle,
                      `mcp-learn-ctx-track:${vaultWs.id}:${res.noteContext.path}`,
                    )
                  : null,
                order: res.noteContext.order,
                mastery: res.noteContext.mastery,
                lastReviewed: res.noteContext.lastReviewed,
                nextReview: res.noteContext.nextReview,
                due: res.noteContext.due,
                overdueDays: res.noteContext.overdueDays,
                unlocked: res.noteContext.unlocked,
                prereqs: res.noteContext.prereqs.map((p, idx) =>
                  fencePrereq(p, `mcp-learn-ctx-p:${vaultWs.id}:${idx}`),
                ),
                dependentLessons: res.noteContext.dependentLessons.map((d, idx) =>
                  fenceLinkedNote(d, `mcp-learn-ctx-dep:${vaultWs.id}:${idx}:${d.path}`),
                ),
                referencingPages: res.noteContext.referencingPages.map((r, idx) =>
                  fenceLinkedNote(r, `mcp-learn-ctx-ref:${vaultWs.id}:${idx}:${r.path}`),
                ),
                referencedLessons: res.noteContext.referencedLessons.map((rl, idx) =>
                  fencePrereq(rl, `mcp-learn-ctx-rl:${vaultWs.id}:${idx}`),
                ),
              },
            }
          : {}),
      };
    },
  },
  {
    name: 'search_stickers',
    scope: 'read',
    title: 'Search the shared clipart/sticker library',
    description:
      'Search the host-wide shared sticker library by keyword query, controlled occasion slug, or category. ' +
      'Read-only: MCP never modifies stickers or notebooks.',
    input: {
      query: z.string().trim().max(200).optional().describe('Optional search query.'),
      occasion: StickerOccasion.optional().describe('Optional controlled holiday/event occasion slug.'),
      category: z.string().trim().max(60).optional().describe('Optional category filter.'),
      limit: limit(50, 20),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const res = await executeSearchStickersTool({ clipart: deps.pocket.clipart }, args);
      if (res.isError) throw new Error(res.content);
      return JSON.parse(res.content) as Record<string, unknown>;
    },
  },
  {
    name: 'list_holidays',
    scope: 'read',
    title: 'List deterministic holidays for a year and regions',
    description:
      'Return deterministic holiday dates from the offline holiday dataset (defaults to US + Chinese traditional). ' +
      'Read-only.',
    input: {
      year: z.number().int().min(1900).max(2100).describe('4-digit Gregorian year.'),
      regions: z.array(z.string().trim().min(1).max(32)).max(20).optional().describe('Optional region codes (e.g. ["US", "CN-TRAD"]).'),
      includeObservances: z.boolean().optional().describe('Include observances (default true).'),
      vault: z.string().trim().min(1).max(200).optional().describe('Optional vault id or name for default holiday regions.'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const res = await executeListHolidaysTool(
        {
          docWorkspaces: deps.pocket.docWorkspaces,
          notesVaultConfig: deps.pocket.notesVaultConfig,
        },
        args,
      );
      if (res.isError) throw new Error(res.content);
      return JSON.parse(res.content) as Record<string, unknown>;
    },
  },
  {
    name: 'get_planner_layout',
    scope: 'read',
    title: 'Get planner page dates and layout regions for a notebook',
    description:
      'Inspect a PDF-backed ink notebook page or date/view and return its page number, size, detected date, and ' +
      'layout regions (day-cell, week-row, month-block, time-slot, section). Read-only.',
    input: {
      vault: z.string().trim().min(1).max(200).optional().describe('Vault id or name from list_vaults.'),
      notebook: z.string().trim().min(1).max(1024).describe('Vault-relative path to the .ink.md notebook.'),
      page: z.number().int().min(1).optional().describe('Optional 1-based page number.'),
      date: z.string().trim().max(32).optional().describe('Optional ISO date (YYYY-MM-DD, YYYY-MM, YYYY-Www, or YYYY).'),
      view: z.enum(['day', 'week', 'month', 'year', 'other']).optional().describe('Optional planner view kind.'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const res = await executeGetPlannerLayoutTool(
        {
          docWorkspaces: deps.pocket.docWorkspaces,
          notesInkNotebooks: deps.pocket.notesInkNotebooks,
        },
        args,
      );
      if (res.isError) throw new Error(res.content);
      return JSON.parse(res.content) as Record<string, unknown>;
    },
  },
  {
    name: 'render_ink_page',
    scope: 'read',
    title: 'Render an ink notebook page as a PNG image',
    description:
      'Render one page of a PDF-backed ink notebook as a size-capped PNG (background PDF + ink strokes + placed stickers + text boxes). ' +
      'Read-only: MCP never modifies notebooks, and page images are never logged or persisted.',
    input: {
      vault: z.string().trim().min(1).max(200).optional().describe('Vault id or name from list_vaults.'),
      notebook: z.string().trim().min(1).max(1024).describe('Vault-relative path to the .ink.md notebook.'),
      page: z.number().int().min(1).optional().describe('Optional 1-based page number.'),
      date: z.string().trim().max(32).optional().describe('Optional ISO date (YYYY-MM-DD, YYYY-MM, YYYY-Www, or YYYY).'),
      view: z.enum(['day', 'week', 'month', 'year', 'other']).optional().describe('Optional planner view kind.'),
      maxDimPx: z.number().int().min(256).max(1600).optional().describe('Optional max width/height cap in pixels (default 1200, max 1600).'),
    },
    readOnly: true,
    async handler(deps, _ctx, args): Promise<McpImageToolResult> {
      const res = await renderInkPageForTool(
        {
          docWorkspaces: deps.pocket.docWorkspaces,
          notesInkNotebooks: deps.pocket.notesInkNotebooks,
          clipart: deps.pocket.clipart,
        },
        args,
      );
      if (!res.ok) throw new Error(res.error);
      return {
        __mcpImageResult: true,
        text: res.text,
        mimeType: 'image/png',
        data: res.pngBase64,
      };
    },
  },
  {
    name: 'get_coderpad_snapshot',
    scope: 'read',
    title: 'Inspect live CoderPad.io workspace snapshot',
    description:
      "Inspect the user's live code, active file, cursor position, Explorer project file tree, Program Output (stack traces, compile/runtime errors, test failures), Terminal output, and recent CoderPad AI Assist messages synced from app.coderpad.io via the PocketAgent Browser Context Chrome extension. Read-only; content is nonce-fenced untrusted browser data.",
    input: {
      file_path: z
        .string()
        .trim()
        .max(300)
        .optional()
        .describe(
          'Optional relative path or filename to read in full with line numbers from the synced CoderPad pad.',
        ),
      pad_url: z
        .string()
        .trim()
        .max(500)
        .optional()
        .describe('Optional CoderPad pad URL or substring when multiple pads were recently synced.'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const filePath =
        typeof args.file_path === 'string' && args.file_path.trim()
          ? args.file_path.trim()
          : undefined;
      const padUrl =
        typeof args.pad_url === 'string' && args.pad_url.trim() ? args.pad_url.trim() : undefined;
      const res = deps.pocket.pageWatch.getCoderPadSnapshotForAi({ filePath, padUrl });
      return {
        connected: res.connected,
        snapshot: res.text,
      };
    },
  },
  {
    name: 'get_live_audio_transcript',
    scope: 'read',
    title: 'Read recent live browser audio transcript',
    description:
      'Read recent speaker-tagged live audio transcript utterances (tab audio / other speaker and optional microphone / user) and recently detected questions captured by the PocketAgent Browser Context Chrome extension. Read-only; content is nonce-fenced untrusted spoken text.',
    input: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Max recent transcript utterances to return (default 30, max 100).'),
      include_questions: z
        .boolean()
        .optional()
        .describe('Whether to include recently detected questions (default true).'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const limit = typeof args.limit === 'number' ? args.limit : undefined;
      const includeQuestions =
        typeof args.include_questions === 'boolean' ? args.include_questions : undefined;
      const res = deps.pocket.pageWatch.getLiveAudioTranscriptForAi({ limit, includeQuestions });
      return {
        hasTranscript: res.hasTranscript,
        transcript: res.text,
      };
    },
  },
  {
    name: 'list_open_tabs',
    scope: 'read',
    title: "List user's open Chrome browser tabs",
    description:
      "List the user's currently open Chrome browser tabs synced by the PocketAgent Browser Context Chrome extension (tab_id, title, query-stripped URL, active/audible state, readable flag, kind='coderpad' | 'web'). Call this first when asked about an open webpage, article, or browser tab, then call read_open_tab(tab_id) to pull the chosen tab's content.",
    input: {
      query: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe('Optional case-insensitive substring filter against tab title, URL, or host.'),
      readable_only: z
        .boolean()
        .optional()
        .describe('If true, only return tabs currently readable by the extension.'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const query =
        typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const readableOnly = args.readable_only === true;
      const res = deps.pocket.pageWatch.listOpenBrowserTabsForAi({ query, readableOnly });
      return {
        hasTabs: res.hasTabs,
        tabs: res.text,
      };
    },
  },
  {
    name: 'read_open_tab',
    scope: 'read',
    title: 'Read content of an open Chrome browser tab',
    description:
      "Pull the live readable content (article/main body text, headings, code blocks, metadata, and any highlighted selection) from an open Chrome tab by tab_id (from list_open_tabs) via the PocketAgent Browser Context extension. Read-only, on-demand, and nonce-fenced. For CoderPad.io tabs (kind='coderpad'), returns the rich live CoderPad snapshot when available.",
    input: {
      tab_id: z
        .number()
        .int()
        .nonnegative()
        .describe('The Chrome tab_id returned by list_open_tabs.'),
      max_chars: z
        .number()
        .int()
        .min(500)
        .max(48_000)
        .optional()
        .describe('Optional max content characters to return (default 24000, max 48000).'),
    },
    readOnly: true,
    async handler(deps, _ctx, args) {
      const tabId = Number(args.tab_id);
      const maxChars = typeof args.max_chars === 'number' ? args.max_chars : undefined;
      const res = await deps.pocket.pageWatch.readOpenBrowserTabForAi({ tabId, maxChars });
      return {
        ok: res.ok,
        content: res.text,
      };
    },
  },

  // ---- attachments (PA-137) -------------------------------------------------
  {
    name: 'upload_attachment',
    scope: 'sessions',
    alsoScopes: ['planner'],
    title: 'Upload a file to attach to a prompt',
    description:
      `Stage a file (at most ${MAX_MCP_ATTACHMENT_BYTES / (1024 * 1024)} MB, base64) to attach to a prompt, and get back an ` +
      'attachmentId. Pass it in `attachments` on start_session, send_prompt, run_coding_task, send_pocket_message or ' +
      'run_pocket_task. Nothing is written into a project until that prompt is sent: then the file lands in the ' +
      "session's .pocketagent/attachments/ (or the Pocket Agent's artifacts/uploads/) and the agent is told its path. " +
      'An id is single-use, expires after an hour unsent, and only this client can use it.',
    input: {
      name: z.string().min(1).max(MAX_ATTACHMENT_NAME_CHARS).describe('The file name, e.g. "report.pdf". Sanitised to a basename.'),
      mediaType: z.string().max(255).optional().describe('e.g. "application/pdf". Informational only.'),
      dataBase64: z.string().min(1).max(MAX_MCP_ATTACHMENT_BASE64).describe('The file\'s bytes, base64-encoded.'),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const encoded = String(args.dataBase64).replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
        throw new Error('dataBase64 is not valid base64.');
      }
      const staged = await deps.work.uploadAttachment(ctx.principal, {
        name: String(args.name),
        ...(typeof args.mediaType === 'string' ? { mediaType: args.mediaType } : {}),
        data: Buffer.from(encoded, 'base64'),
      });
      return { ...staged, expiresInSeconds: 3600 };
    },
  },
  {
    name: 'generate_image',
    scope: 'sessions',
    alsoScopes: ['planner'],
    title: 'Generate a raster image using the configured image model',
    description:
      'Generate a raster image (PNG, JPEG, or WebP) such as a UI mockup, illustration, diagram, or photo using ' +
      "PocketAgent's configured Image generation model (Settings → Providers and Models). Returns both a JSON metadata " +
      'summary and an inline MCP image block so the calling agent can inspect the result. Optionally saves the file to ' +
      '`outputPath` inside an added project folder.',
    input: {
      prompt: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('Detailed visual description of the image to generate.'),
      aspectRatio: z
        .enum(GENERATED_IMAGE_ASPECT_RATIOS)
        .optional()
        .describe('Target aspect ratio: "1:1" (default), "16:9", "4:3", "3:4", or "9:16".'),
      outputPath: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .optional()
        .describe(
          'Optional absolute file path inside an added project folder where the generated image will be saved. ' +
            'Omit to return the image inline without writing to disk.',
        ),
    },
    readOnly: false,
    async handler(deps, _ctx, args): Promise<McpImageToolResult> {
      const prompt = String(args.prompt).trim();
      const aspectRatio =
        typeof args.aspectRatio === 'string'
          ? (args.aspectRatio as GeneratedImageAspectRatio)
          : undefined;
      const preflight =
        typeof args.outputPath === 'string' && args.outputPath.trim().length > 0
          ? await preflightMcpImageOutputPath(deps, args.outputPath)
          : null;

      const generated = await deps.pocket.clipartGenerate.generateRawImage({
        prompt,
        ...(aspectRatio ? { aspectRatio } : {}),
      });

      const savedPath = preflight
        ? await writeMcpGeneratedImage(deps, preflight, generated.ext, generated.bytes)
        : null;

      return {
        __mcpImageResult: true,
        text: JSON.stringify(
          {
            ok: true,
            modelLabel: generated.modelLabel,
            providerLabel: generated.providerLabel,
            mimeType: generated.mimeType,
            bytes: generated.bytes.byteLength,
            aspectRatio: aspectRatio ?? '1:1',
            ...(savedPath ? { savedPath } : {}),
          },
          null,
          2,
        ),
        mimeType: generated.mimeType,
        data: generated.bytes.toString('base64'),
      };
    },
  },
  {
    name: 'edit_image',
    scope: 'sessions',
    alsoScopes: ['planner'],
    title: 'Edit an existing raster image using the configured image model',
    description:
      'Edit an existing raster image (PNG, JPEG, or WebP) inside an added project folder using ' +
      "PocketAgent's configured Image model (Ideogram Precise Edit, Gemini Nano Banana / Flash Image, or OpenAI Images Edit). " +
      'Returns both a JSON metadata summary and an inline MCP image block so the calling agent can inspect the edit. ' +
      'Optionally saves the edited image to `outputPath` inside an added project folder.',
    input: {
      imagePath: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .describe('Absolute file path to the source PNG/JPEG/WebP image inside an added project folder.'),
      prompt: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('Detailed natural-language description of the edit to apply.'),
      maskPath: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .optional()
        .describe('Optional absolute file path to a black-and-white mask image inside an added project folder.'),
      referenceImagePaths: z
        .array(z.string().trim().min(1).max(4096))
        .max(4)
        .optional()
        .describe('Optional up to 4 absolute file paths to reference images inside added project folders.'),
      outputPath: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .optional()
        .describe(
          'Optional absolute file path inside an added project folder where the edited image will be saved. ' +
            'Omit to return the image inline without writing to disk.',
        ),
    },
    readOnly: false,
    async handler(deps, _ctx, args): Promise<McpImageToolResult> {
      const prompt = String(args.prompt).trim();
      const sourceImg = await readMcpWorkspaceImageFile(deps, String(args.imagePath), 'imagePath');
      const maskImg =
        typeof args.maskPath === 'string' && args.maskPath.trim().length > 0
          ? await readMcpWorkspaceImageFile(deps, args.maskPath, 'maskPath')
          : null;
      const referenceImages = [];
      if (Array.isArray(args.referenceImagePaths)) {
        for (const rawRef of args.referenceImagePaths.slice(0, 4)) {
          referenceImages.push(await readMcpWorkspaceImageFile(deps, String(rawRef), 'referenceImagePaths'));
        }
      }
      const preflight =
        typeof args.outputPath === 'string' && args.outputPath.trim().length > 0
          ? await preflightMcpImageOutputPath(deps, args.outputPath)
          : null;

      const edited = await deps.pocket.clipartGenerate.editRawImage({
        prompt,
        imageBytes: sourceImg.bytes,
        imageMimeType: sourceImg.mimeType,
        imageFileName: sourceImg.fileName,
        ...(maskImg
          ? {
              maskBytes: maskImg.bytes,
              maskMimeType: maskImg.mimeType,
              maskFileName: maskImg.fileName,
            }
          : {}),
        ...(referenceImages.length > 0
          ? {
              referenceImages: referenceImages.map((r) => ({
                bytes: r.bytes,
                mimeType: r.mimeType,
                fileName: r.fileName,
              })),
            }
          : {}),
      });

      const savedPath = preflight
        ? await writeMcpGeneratedImage(deps, preflight, edited.ext, edited.bytes)
        : null;

      return {
        __mcpImageResult: true,
        text: JSON.stringify(
          {
            ok: true,
            sourceImagePath: sourceImg.canonicalPath,
            modelLabel: edited.modelLabel,
            providerLabel: edited.providerLabel,
            mimeType: edited.mimeType,
            bytes: edited.bytes.byteLength,
            ...(savedPath ? { savedPath } : {}),
          },
          null,
          2,
        ),
        mimeType: edited.mimeType,
        data: edited.bytes.toString('base64'),
      };
    },
  },

  // ---- sessions ------------------------------------------------------------
  {
    name: 'start_session',
    scope: 'sessions',
    title: 'Start a coding-agent session',
    description:
      'Start a coding agent (structured transport) in a project folder with a first prompt. Returns immediately with a ' +
      'sessionId; use wait_for_turn for the answer, or run_coding_task to do both. Tool calls that need approval wait ' +
      'for a human in PocketAgent. If another session is mid-turn in the same working tree, the prompt queues behind it.',
    input: {
      cwd: z.string().min(1).max(4096).describe('Directory inside an added project folder.'),
      agent: z.string().min(1).max(200).describe('An agent id from list_agents, e.g. "claude".'),
      prompt: z.string().min(1).max(100_000),
      title: z.string().optional(),
      model: z.string().max(200).optional(),
      effort: EffortLevel.nullable().optional(),
      worktree: z
        .enum(['none', 'new-branch'])
        .optional()
        .describe(
          '"new-branch" works in a git worktree (on a newly minted branch, or creating/reusing `branchName` when set). Default "none".',
        ),
      branchName: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe('Exact branch name to create or reuse with worktree "new-branch". Takes precedence over branchBase.'),
      branchBase: z.string().max(60).optional().describe('Readable base for the minted branch name.'),
      resumeConversationId: z.string().max(200).optional().describe('Continue an existing conversation (claude).'),
      attachments: attachmentsInput,
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const started = await deps.work.startSession(ctx.principal, ctx.depth, startInput(args), { dispatchOrigin: ctx.dispatchOrigin ?? null });
      return started;
    },
  },
  {
    name: 'send_prompt',
    scope: 'sessions',
    title: 'Send a prompt to a session',
    description:
      'Send a follow-up prompt to a structured session. A finished session is resumed into a new one. ' +
      'If another session is mid-turn in the same tree, the prompt queues.',
    input: { sessionId, prompt: z.string().min(1).max(100_000), attachments: attachmentsInput },
    readOnly: false,
    async handler(deps, ctx, args) {
      return deps.work.sendPrompt(ctx.principal, ctx.depth, String(args.sessionId), String(args.prompt), attachmentIds(args), {
        dispatchOrigin: ctx.dispatchOrigin ?? null,
      });
    },
  },
  {
    name: 'wait_for_turn',
    scope: 'sessions',
    title: 'Wait for a session’s turn',
    description:
      'Wait for a session’s current turn to finish and return its final answer. States: complete, awaiting_approval ' +
      '(a human must answer in PocketAgent — you cannot), queued, still_running (call again), ended.',
    input: { sessionId, timeoutSeconds: waitSeconds },
    readOnly: true,
    async handler(deps, ctx, args) {
      return waitWithProgress(ctx, (o) =>
        deps.work.waitForTurn(String(args.sessionId), (args.timeoutSeconds as number | undefined) ?? DEFAULT_WAIT_SECONDS, o),
      );
    },
  },
  {
    name: 'run_coding_task',
    scope: 'sessions',
    title: 'Run a coding task and get the answer',
    description:
      'start_session + wait_for_turn in one call: give a coding agent a task and get its final answer. If the task ' +
      'outlasts the wait, returns the sessionId with state still_running — keep calling wait_for_turn.',
    input: {
      cwd: z.string().min(1).max(4096),
      agent: z.string().min(1).max(200),
      prompt: z.string().min(1).max(100_000),
      title: z.string().optional(),
      model: z.string().max(200).optional(),
      effort: EffortLevel.nullable().optional(),
      worktree: z.enum(['none', 'new-branch']).optional(),
      branchName: z.string().min(1).max(120).optional(),
      branchBase: z.string().max(60).optional(),
      attachments: attachmentsInput,
      timeoutSeconds: waitSeconds,
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const started = await deps.work.startSession(ctx.principal, ctx.depth, startInput(args), { dispatchOrigin: ctx.dispatchOrigin ?? null });
      const result = await waitWithProgress(ctx, (o) =>
        deps.work.waitForTurn(started.sessionId, (args.timeoutSeconds as number | undefined) ?? MAX_WAIT_SECONDS, o),
      );
      return { ...result, cwd: started.cwd };
    },
  },
  {
    name: 'interrupt_session',
    scope: 'sessions',
    title: 'Interrupt a session’s turn',
    description: 'Stop the current turn of a session this MCP client started. The session stays alive.',
    input: { sessionId },
    readOnly: false,
    async handler(deps, ctx, args) {
      return { interrupted: await deps.work.interruptSession(ctx.principal, String(args.sessionId)) };
    },
  },
  {
    name: 'stop_session',
    scope: 'sessions',
    title: 'Stop a session',
    description: 'End a session this MCP client started. Its transcript is kept.',
    input: { sessionId },
    readOnly: false,
    destructive: true,
    async handler(deps, ctx, args) {
      deps.work.stopSession(ctx.principal, String(args.sessionId));
      return { stopped: true };
    },
  },

  // ---- planner -------------------------------------------------------------
  {
    name: 'create_pocket_chat',
    scope: 'planner',
    title: 'Create a Pocket Agent chat',
    description: 'Create a chat with a Pocket Agent. Its mutating tools still need a human’s approval in PocketAgent.',
    input: {
      workspaceId: z.string().min(1).max(200).describe('A Pocket Agent id from list_pocket_agents.'),
      title: z.string().max(200).optional(),
      modelId: z.string().max(200).optional(),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const id = deps.work.createPocketChat(
        ctx.principal,
        ctx.depth,
        {
          workspaceId: String(args.workspaceId),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
          ...(typeof args.modelId === 'string' ? { modelId: args.modelId } : {}),
        },
        { dispatchOrigin: ctx.dispatchOrigin ?? null },
      );
      return { chatId: id };
    },
  },
  {
    name: 'send_pocket_message',
    scope: 'planner',
    title: 'Message a Pocket Agent',
    description: 'Send a message to a Pocket Agent chat and wait (up to timeoutSeconds) for its reply.',
    input: { chatId, message: z.string().min(1).max(100_000), attachments: attachmentsInput, timeoutSeconds: waitSeconds },
    readOnly: false,
    async handler(deps, ctx, args) {
      const id = String(args.chatId);
      await deps.work.sendPocketMessage(ctx.principal, id, String(args.message), attachmentIds(args));
      return waitWithProgress(ctx, (o) =>
        deps.work.waitForPocketTurn(id, (args.timeoutSeconds as number | undefined) ?? DEFAULT_WAIT_SECONDS, o),
      );
    },
  },
  {
    name: 'run_pocket_task',
    scope: 'planner',
    title: 'Run a Pocket Agent task',
    description: 'create_pocket_chat + send_pocket_message in one call: give a Pocket Agent a task and get its reply.',
    input: {
      workspaceId: z.string().min(1).max(200),
      message: z.string().min(1).max(100_000),
      title: z.string().max(200).optional(),
      attachments: attachmentsInput,
      timeoutSeconds: waitSeconds,
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const id = deps.work.createPocketChat(
        ctx.principal,
        ctx.depth,
        {
          workspaceId: String(args.workspaceId),
          ...(typeof args.title === 'string' ? { title: args.title } : {}),
        },
        { dispatchOrigin: ctx.dispatchOrigin ?? null },
      );
      await deps.work.sendPocketMessage(ctx.principal, id, String(args.message), attachmentIds(args));
      return waitWithProgress(ctx, (o) =>
        deps.work.waitForPocketTurn(id, (args.timeoutSeconds as number | undefined) ?? MAX_WAIT_SECONDS, o),
      );
    },
  },
  {
    name: 'wait_for_pocket_turn',
    scope: 'planner',
    title: 'Wait for a Pocket Agent reply',
    description: 'Wait for a Pocket Agent chat’s turn to finish. Same states as wait_for_turn.',
    input: { chatId, timeoutSeconds: waitSeconds },
    readOnly: true,
    async handler(deps, ctx, args) {
      return waitWithProgress(ctx, (o) =>
        deps.work.waitForPocketTurn(String(args.chatId), (args.timeoutSeconds as number | undefined) ?? DEFAULT_WAIT_SECONDS, o),
      );
    },
  },
  {
    name: 'interrupt_pocket_chat',
    scope: 'planner',
    title: 'Interrupt a Pocket Agent turn',
    description: 'Stop the current turn of a Pocket Agent chat this MCP client created.',
    input: { chatId },
    readOnly: false,
    async handler(deps, ctx, args) {
      return { interrupted: await deps.work.interruptPocketChat(ctx.principal, String(args.chatId)) };
    },
  },

  // ---- admin ---------------------------------------------------------------
  {
    name: 'add_workspace',
    scope: 'admin',
    title: 'Add a project folder',
    description: 'Add a project folder. From then on, agents may run inside it. Logged.',
    input: { path: z.string().min(1).max(4096), create: z.boolean().optional().describe('Create the folder if missing.') },
    readOnly: false,
    async handler(deps, ctx, args) {
      return deps.api.call(ctx.principal, 'POST', '/api/workspaces/add', {
        path: String(args.path),
        ...(args.create === true ? { create: true } : {}),
      });
    },
  },
  {
    name: 'remove_workspace',
    scope: 'admin',
    title: 'Remove a project folder',
    description: 'Forget a project folder. Nothing on disk is deleted; sessions already running keep running.',
    input: { path: z.string().min(1).max(4096) },
    readOnly: false,
    destructive: true,
    async handler(deps, ctx, args) {
      return deps.api.call(ctx.principal, 'POST', '/api/workspaces/remove', { path: String(args.path) });
    },
  },
  {
    name: 'create_worktree',
    scope: 'admin',
    title: 'Create a git worktree',
    description: 'Create a git worktree of a project folder, on a new branch or the current one.',
    input: {
      cwd: z.string().min(1).max(4096),
      branchMode: z.enum(['new', 'current']),
      branchName: z.string().max(200).optional(),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      return deps.api.call(ctx.principal, 'POST', '/api/projects/worktree', {
        cwd: String(args.cwd),
        branchMode: args.branchMode,
        ...(typeof args.branchName === 'string' ? { branchName: args.branchName } : {}),
      });
    },
  },
  {
    name: 'delete_worktree',
    scope: 'admin',
    title: 'Delete a git worktree',
    description: 'Delete a worktree. Refused while a session is running in it, or if it has uncommitted or unmerged work.',
    input: { cwd: z.string().min(1).max(4096) },
    readOnly: false,
    destructive: true,
    async handler(deps, ctx, args) {
      return deps.api.call(ctx.principal, 'POST', '/api/projects/worktree/delete', { cwd: String(args.cwd) });
    },
  },
  {
    name: 'hide_chat',
    scope: 'admin',
    title: 'Remove a chat from the list',
    description: 'Remove a finished chat from the home screen. The transcript on disk is never deleted.',
    input: {
      sessionId: z.string().max(200).optional(),
      conversationId: z.string().max(200).optional(),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      return deps.api.call(ctx.principal, 'POST', '/api/chats/remove', {
        ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
        ...(typeof args.conversationId === 'string' ? { conversationId: args.conversationId } : {}),
      });
    },
  },
  {
    name: 'clear_finished',
    scope: 'admin',
    title: 'Clear finished chats in a folder',
    description: 'Remove every finished chat in one project folder from the list. Transcripts are kept on disk.',
    input: { cwd: z.string().min(1).max(4096) },
    readOnly: false,
    async handler(deps, ctx, args) {
      return deps.api.call(ctx.principal, 'POST', '/api/projects/clear-finished', { cwd: String(args.cwd) });
    },
  },
  {
    name: 'create_webhook',
    scope: 'admin',
    title: 'Create an inbound webhook',
    description:
      'Create a new inbound webhook (POST /api/webhooks) for Jira, Bamboo, Forgejo Actions, or Forgejo Issues. ' +
      'Required fields inside webhook: name, cwd, agent, config ({ type, filter, ... }). Optional: slug, enabled, ' +
      'authMode ("hmac" default; Bamboo requires "bearer"), hostId, worktreeMode, model, effort, autoSelectAgentModel, ' +
      'promptTemplate, conversationMode, overlapPolicy, directoryPolicy, autoRoute, skipQueueLabelEnabled, ' +
      'agentIdentity, maxConcurrent, storePayloads. Never accepts skip-permissions flags or client-supplied secrets; ' +
      'returns { webhook, secret, token? } once so the caller can configure the upstream provider.',
    input: {
      webhook: z
        .record(z.string(), z.unknown())
        .describe('New webhook specification (name, cwd, agent, config, and optional fields; no skip-permissions or secret inputs).'),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const rawWebhook =
        args.webhook && typeof args.webhook === 'object' && !Array.isArray(args.webhook)
          ? (args.webhook as Record<string, unknown>)
          : {};
      rejectForbiddenConfigKeys(rawWebhook, 'create_webhook');
      return deps.api.call(ctx.principal, 'POST', '/api/webhooks', rawWebhook);
    },
  },
  {
    name: 'update_webhook',
    scope: 'admin',
    title: 'Update an inbound webhook',
    description:
      'Update an existing inbound webhook (PATCH /api/webhooks/:id) — e.g. enabled, name, slug, config, cwd, agent, ' +
      'model, effort, promptTemplate, conversationMode, overlapPolicy, directoryPolicy, or maxConcurrent. ' +
      'Never accepts secrets or skip-permissions flags, and cannot delete a webhook.',
    input: {
      id: z.string().min(1).max(200).describe('The webhook id from list_webhooks.'),
      patch: z.record(z.string(), z.unknown()).describe('Partial webhook patch.'),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const id = String(args.id ?? '').trim();
      if (!id) throw new Error('No webhook id provided.');
      const rawPatch =
        args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch)
          ? (args.patch as Record<string, unknown>)
          : {};
      rejectForbiddenConfigKeys(rawPatch, 'update_webhook');
      return deps.api.call(ctx.principal, 'PATCH', `/api/webhooks/${encodeURIComponent(id)}`, rawPatch);
    },
  },
  {
    name: 'update_cron_job',
    scope: 'admin',
    title: 'Update a scheduled job',
    description:
      'Update an existing scheduled job (PATCH /api/cron/jobs/:id) — e.g. enabled, name, preset, cronExpr, timeZone, ' +
      'cwd, agent, docWorkspaceId (nullable; pocketagent only), worktreeMode, model, effort, prompt, overlapPolicy, ' +
      'or retentionDays. ' +
      'Never accepts secrets or skip-permissions flags, and cannot create or delete a scheduled job.',
    input: {
      id: z.string().min(1).max(200).describe('The scheduled job id from list_cron_jobs.'),
      patch: z.record(z.string(), z.unknown()).describe('Partial scheduled-job patch.'),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const id = String(args.id ?? '').trim();
      if (!id) throw new Error('No scheduled job id provided.');
      const rawPatch =
        args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch)
          ? (args.patch as Record<string, unknown>)
          : {};
      rejectForbiddenConfigKeys(rawPatch, 'update_cron_job');
      return deps.api.call(ctx.principal, 'PATCH', `/api/cron/jobs/${encodeURIComponent(id)}`, rawPatch);
    },
  },
  {
    name: 'update_custom_claude_provider',
    scope: 'admin',
    title: 'Update a custom Claude provider',
    description:
      'Update an existing custom Claude provider (PATCH /api/custom-claude-providers/:id) — name, providerKind, ' +
      'baseUrl, models, defaultModel, smallModel, or allowUnattended. Never accepts apiKey.',
    input: {
      id: z.string().min(1).max(200).describe('The provider id.'),
      patch: z.record(z.string(), z.unknown()).describe('Partial custom Claude provider patch (no apiKey).'),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const id = String(args.id ?? '').trim();
      if (!id) throw new Error('No custom Claude provider id provided.');
      const rawPatch =
        args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch)
          ? (args.patch as Record<string, unknown>)
          : {};
      rejectForbiddenConfigKeys(rawPatch, 'update_custom_claude_provider');
      return deps.api.call(ctx.principal, 'PATCH', `/api/custom-claude-providers/${encodeURIComponent(id)}`, rawPatch);
    },
  },
  {
    name: 'update_planner_settings',
    scope: 'admin',
    title: 'Update Pocket Agent planner settings',
    description:
      'Update Pocket Agent planner settings (PATCH /api/planner/settings) — e.g. baseUrl, embeddingBaseUrl, ' +
      'embeddingModelId, webSearchEnabled, urlFetchEnabled, mcpEnabled, meInstruction, toolsInstruction, or compaction ' +
      'settings. Never accepts API keys or yolo/skip-permissions flags.',
    input: {
      patch: z.record(z.string(), z.unknown()).describe('Partial planner settings patch (no API keys or approval bypass flags).'),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const rawPatch =
        args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch)
          ? (args.patch as Record<string, unknown>)
          : {};
      rejectForbiddenConfigKeys(rawPatch, 'update_planner_settings');
      return deps.api.call(ctx.principal, 'PATCH', '/api/planner/settings', rawPatch);
    },
  },
  {
    name: 'provision_request',
    scope: 'admin',
    title: 'Execute a template-provisioning route step',
    description:
      'Internal admin-scoped step used by the Hub template provisioner (PA-70 / PA-135) to run an allowlisted ' +
      'template provisioning call against this backend’s existing routes with MCP principal attribution.',
    input: {
      method: z.enum(['GET', 'POST', 'PATCH', 'DELETE']),
      path: z.string().min(1).max(1024),
      body: z.record(z.string(), z.unknown()).optional(),
    },
    readOnly: false,
    async handler(deps, ctx, args) {
      const method = args.method as 'GET' | 'POST' | 'PATCH' | 'DELETE';
      const reqPath = String(args.path ?? '');
      if (!isAllowedProvisionRoute(method, reqPath)) {
        throw new Error(`Refusing: ${method} ${reqPath} is not an allowlisted template provisioning route.`);
      }
      const body =
        args.body && typeof args.body === 'object' && !Array.isArray(args.body)
          ? (args.body as Record<string, unknown>)
          : undefined;
      if (body !== undefined) {
        rejectForbiddenConfigKeys(body, 'provision_template');
      }
      return deps.api.request(ctx.principal, method, reqPath, body);
    },
  },
];

const FORBIDDEN_APPROVAL_KEYS = new Set([
  'skipPermissions',
  'skipPermissionsEnabled',
  'yoloEnabled',
  'skipToolApprovals',
  'skipToolApprovalsEnabled',
]);

const FORBIDDEN_SECRET_KEYS = new Set([
  'apiKey',
  'botToken',
  'secret',
  'token',
  'embeddingApiKey',
  'webSearchApiKey',
  'urlFetchApiKey',
  'bearerToken',
  'headerValue',
]);

/** PA-244 / PA-245 / PA-246 / PA-247 / PA-311 / PA-312: prompt and note autocomplete
    settings direct human draft/note keystrokes, rich context selection, and
    opt-in text logging, so MCP principals cannot change them. */
const FORBIDDEN_AUTOCOMPLETE_KEYS = new Set([
  'autocompleteModelId',
  'autocompleteRequestType',
  'autocompleteLogText',
  'autocompleteContextLevel',
  'noteAutocompleteMode',
  'noteAutocompleteContextLevel',
]);

/** PA-316 / PA-319: note dictation model, language, and LLM cleanup mode direct human voice audio and note privacy, so MCP
    principals cannot change them. */
const FORBIDDEN_NOTE_DICTATION_KEYS = new Set([
  'noteDictationSttModelId',
  'noteDictationLanguage',
  'noteDictationCleanupMode',
]);

/** PA-322: chat transcript search indexing mode and embedding age cap control whether private chat
    transcripts are sent to an external embedding endpoint, so MCP principals cannot change them. */
const FORBIDDEN_TRANSCRIPT_SEARCH_KEYS = new Set([
  'transcriptSearchIndexMode',
  'transcriptSearchEmbeddingMaxAgeDays',
]);

export function rejectForbiddenConfigKeys(rawPatch: Record<string, unknown>, toolName: string): void {
  for (const key of Object.keys(rawPatch)) {
    if (FORBIDDEN_APPROVAL_KEYS.has(key)) {
      throw new Error(
        `Refusing: ${key} cannot be changed through ${toolName}. A human must flip that switch from the Settings page.`,
      );
    }
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new Error(
        `Refusing: ${key} is a secret field and cannot be set, changed or read through ${toolName}. Re-enter it from the Settings page.`,
      );
    }
    if (FORBIDDEN_AUTOCOMPLETE_KEYS.has(key)) {
      throw new Error(
        `Refusing: ${key} cannot be changed through ${toolName}. Configure prompt autocomplete from the Settings page.`,
      );
    }
    if (FORBIDDEN_NOTE_DICTATION_KEYS.has(key)) {
      throw new Error(
        `Refusing: ${key} cannot be changed through ${toolName}. Configure note dictation from the Settings page.`,
      );
    }
    if (FORBIDDEN_TRANSCRIPT_SEARCH_KEYS.has(key)) {
      throw new Error(
        `Refusing: ${key} cannot be changed through ${toolName}. Configure chat transcript search from the Settings page.`,
      );
    }
  }
}

const PROVISION_ROUTE_PATTERNS: readonly { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; pattern: RegExp }[] = [
  { method: 'GET', pattern: /^\/api\/planner\/workspaces$/ },
  { method: 'POST', pattern: /^\/api\/planner\/workspaces$/ },
  { method: 'PATCH', pattern: /^\/api\/planner\/workspaces\/[^/]+$/ },
  { method: 'POST', pattern: /^\/api\/planner\/workspaces\/[^/]+\/tools$/ },
  { method: 'GET', pattern: /^\/api\/mcp-registries$/ },
  { method: 'POST', pattern: /^\/api\/mcp-registries$/ },
  { method: 'PATCH', pattern: /^\/api\/mcp-registries\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/custom-claude-providers$/ },
  { method: 'POST', pattern: /^\/api\/custom-claude-providers$/ },
  { method: 'PATCH', pattern: /^\/api\/custom-claude-providers\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/planner\/skills$/ },
  { method: 'POST', pattern: /^\/api\/planner\/skills\/import$/ },
  { method: 'GET', pattern: /^\/api\/planner\/settings$/ },
  { method: 'PATCH', pattern: /^\/api\/planner\/settings$/ },
  { method: 'DELETE', pattern: /^\/api\/planner\/models$/ },
  { method: 'POST', pattern: /^\/api\/planner\/models$/ },
];

export function isAllowedProvisionRoute(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', reqPath: string): boolean {
  return PROVISION_ROUTE_PATTERNS.some((entry) => entry.method === method && entry.pattern.test(reqPath));
}

function startInput(args: Record<string, unknown>): StartSessionInput {
  return {
    cwd: String(args.cwd),
    agent: String(args.agent),
    prompt: String(args.prompt),
    ...(typeof args.title === 'string' ? { title: clampTitle(args.title) } : {}),
    ...(typeof args.model === 'string' ? { model: args.model } : {}),
    ...(args.effort !== undefined ? { effort: args.effort as z.infer<typeof EffortLevel> | null } : {}),
    ...(args.worktree === 'new-branch' || args.worktree === 'none'
      ? { worktree: args.worktree as 'new-branch' | 'none' }
      : {}),
    ...(typeof args.branchName === 'string' ? { branchName: args.branchName } : {}),
    ...(typeof args.branchBase === 'string' ? { branchBase: args.branchBase } : {}),
    ...(typeof args.resumeConversationId === 'string' ? { resumeConversationId: args.resumeConversationId } : {}),
    ...(attachmentIds(args).length > 0 ? { attachments: attachmentIds(args) } : {}),
  };
}
