import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ChatSummary,
  CronJobSummary,
  CronRunStatus,
  GitStatus,
  HostCapabilityDesktopControl,
  HostHolderStatus,
  HostInfo,
  NoteVaultCodingChat,
  ProjectInfo,
  QueuedRunSummary,
  SessionInfo,
  ShellSessionSummary,
  WebhookDeliveryStatus,
  WebhookSummary,
  WebhookType,
} from '@pocketagent/protocol';
import {
  BambooWebhookFilter,
  ForgejoActionsWebhookFilter,
  ForgejoIssueWebhookFilter,
  JiraWebhookFilter,
  SERVER_PROTOCOL_RANGE,
} from '@pocketagent/protocol';
import type { ConversationStore } from '../conversations/index.js';
import { describeJiraFilter } from '../webhooks/jira.js';
import { describeBambooFilter } from '../webhooks/bamboo.js';
import { describeForgejoActionsFilter } from '../webhooks/forgejo-actions.js';
import { describeForgejoIssueFilter } from '../webhooks/forgejo-issue.js';
import { GitStatusTracker } from '../git/status.js';
// `findWorktreeRoot` lives in a pure path module rather than here, so the run
// queue can roll a cwd up to its working tree without importing this service.
import { findWorktreeRoot } from '../git/worktree-paths.js';
import { canonicalizePath, canonicalPathKey } from '../path-identity.js';
import { buildEffectiveSessionPins, isSessionPinned, readAllPinnedItems } from '../chats/pins.js';
import { readChatReadMarks, sessionAttention, type ReadMarks } from '../chats/read-marks.js';
import { isContained, type WorkspaceRegistry } from '../workspaces/index.js';
import type { HostProfileCapabilities } from '../capabilities/host-profile.js';
import {
  AUTO_HIDDEN_DIRS,
  readCronJobs,
  readCronRunConversationIds,
  readDeletedPlannerChatIds,
  readWebhookDeliveryConversationIds,
  readWebhooks,
  readHiddenChats,
  unhideChat,
  readProjectVisibility,
  setProjectVisibility,
  readPlannerChatConversationIds,
  readPlannerChatSessionIds,
  readMcpConversationClients,
  readMcpOwnedTargets,
  type Db,
} from '../db/index.js';

/**
 * The home screen's data: every directory something has happened in, and every
 * chat inside it.
 *
 * The server composes this rather than letting the client join three endpoints.
 * The merge below needs the workspace registry and the transcript store, and a
 * phone should not pay three round trips to draw its first screen.
 */

export const VIRTUAL_WEBHOOKS_CWD = 'virtual:webhooks';

/**
 * PA-314: Single-directory git metadata returned by `ProjectService.gitInfoForCwd`
 * for `GET /api/sessions/:id` without scanning unrelated workspace projects.
 */
export interface SessionGitInfo {
  gitBranch: string | null;
  gitStatus: GitStatus | null;
  gitCommit: string | null;
  worktreeName: string | null;
}

/**
 * The agent id every shell session runs under (`agents/shell.ts`).
 *
 * Compared against literally rather than by asking the registry: this module
 * has no `AgentRegistry` reference, the id is part of the wire protocol
 * (`ShellDialog` and `NewSessionDialog` both send it), and the reserved
 * `pocket:` prefix already establishes that agent ids are values this codebase
 * matches on.
 */
const SHELL_AGENT_ID = 'shell';

/**
 * Whether a session belongs in the home screen's "Shell" category (PA-25)
 * rather than under the directory it happens to be running in.
 *
 * Two kinds qualify, and the reporter asked for both ("put all shell sessions
 * there"): a session that adopted a foreign tmux pane, and a plain interactive
 * shell we spawned ourselves. Neither is a conversation *about* a project — it
 * is a prompt someone types into — so filing it as a chat inside a project
 * folder put a raw shell in the same list as the agent work it is not.
 *
 * `adopted` is kept as an independent clause rather than folded into the agent
 * check, because an adopted pane is whatever the *user's* tmux was already
 * running (a vim, a build, another agent) and only ever gets `agent: 'shell'`
 * by convention of the two call sites that create one. A pane adopted some
 * other way must still land here: the alternative is a terminal nobody can
 * find, which is strictly worse than one filed under a slightly wrong heading.
 */
export function isShellSession(session: SessionInfo): boolean {
  return session.adopted || session.agent === SHELL_AGENT_ID;
}

export interface ProjectServiceOptions {
  workspaces: WorkspaceRegistry;
  conversations: ConversationStore;
  db: Db;
  version: string;
  /** Overridable in tests. */
  hostname?: string;
  /** How many transcripts to scan. Bounds the cost on a long-lived install. */
  conversationLimit?: number;
  /**
   * See `Config.codeServerBaseUrl`. A getter, not a snapshotted value, so a
   * live `PATCH /api/settings` change (it's one of the "live" fields — see
   * `settings/fields.ts`) is reflected without a restart.
   */
  getCodeServerBaseUrl?: () => string | null;
  /** Overridable in tests, so a scenario can force a fresh `git status` between two `list()` calls. */
  gitStatusTtlMs?: number;
  /**
   * Agent work waiting on a working tree, keyed by that tree (PA-11).
   *
   * A getter composed by the caller rather than a service handed in, because
   * two independent producers contribute — inbound webhook deliveries and a
   * human's own queued prompts — and this service has no business knowing
   * either exists. Optional: a queue is a strict addition to the tree, so every
   * existing construction keeps working and simply reports none.
   */
  getQueuedWork?: () => Map<string, QueuedRunSummary[]>;
  /**
   * Live session count for `HostInfo.runningSessions` (PA-67).
   *
   * A getter for the same reason `getQueuedWork` is one, plus a sequencing
   * one: `app.ts` builds this service *before* `SessionManager` (which needs
   * nothing from it), so the only way to read a live count is a closure
   * evaluated per request. Optional, so every existing construction — and
   * every test — keeps working and simply reports no count.
   */
  getRunningSessions?: () => number;
  /**
   * PA-188: Canonical paths of registered Notes vaults (`doc_workspaces` with
   * `kind = 'notes'`). Vaults are registered in `WorkspaceRegistry` so coding
   * agents, containment, and worktrees work unchanged, but they live in the
   * home screen's "Notes" category rather than "Projects".
   */
  getNoteVaultPaths?: () => ReadonlySet<string>;
  /**
   * PA-275: Measured host profile and feature support (`profile`,
   * `profileReasons`, `processBackends`, `tmuxAdoption`, `systemdScope`).
   * Optional so direct unit constructions stay compatible.
   */
  getHostProfile?: () => HostProfileCapabilities;
  /**
   * PA-278: Cached/static desktop control capability status.
   * Optional so direct unit constructions stay compatible.
   */
  getDesktopControl?: () => HostCapabilityDesktopControl;
  /**
   * PA-289: Session holder daemon status and held vs direct live counts.
   * Optional so direct unit constructions stay compatible.
   */
  getHolderStatus?: () => HostHolderStatus;
  /** Injectable platform for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

export class ProjectService {
  private readonly workspaces: WorkspaceRegistry;
  private readonly conversations: ConversationStore;
  private readonly db: Db;
  private readonly version: string;
  private readonly hostname: string;
  private readonly conversationLimit: number;
  private readonly getCodeServerBaseUrl: () => string | null;
  private readonly gitStatus: GitStatusTracker;
  private readonly getQueuedWork: () => Map<string, QueuedRunSummary[]>;
  private readonly getRunningSessions: (() => number) | null;
  private readonly getNoteVaultPaths: () => ReadonlySet<string>;
  private readonly getHostProfile: (() => HostProfileCapabilities) | null;
  private readonly getDesktopControl: (() => HostCapabilityDesktopControl) | null;
  private readonly getHolderStatus: (() => HostHolderStatus) | null;
  private readonly platform: NodeJS.Platform;

  constructor(options: ProjectServiceOptions) {
    this.workspaces = options.workspaces;
    this.conversations = options.conversations;
    this.db = options.db;
    this.version = options.version;
    this.hostname = options.hostname ?? os.hostname();
    this.conversationLimit = options.conversationLimit ?? 60;
    this.getCodeServerBaseUrl = options.getCodeServerBaseUrl ?? (() => null);
    this.gitStatus = new GitStatusTracker(options.gitStatusTtlMs);
    this.getQueuedWork = options.getQueuedWork ?? ((): Map<string, QueuedRunSummary[]> => new Map());
    this.getRunningSessions = options.getRunningSessions ?? null;
    this.getNoteVaultPaths = options.getNoteVaultPaths ?? ((): ReadonlySet<string> => new Set());
    this.getHostProfile = options.getHostProfile ?? null;
    this.getDesktopControl = options.getDesktopControl ?? null;
    this.getHolderStatus = options.getHolderStatus ?? null;
    this.platform = options.platform ?? process.platform;
  }

  /**
   * This machine.
   *
   * The id is derived from the hostname and the workspace roots rather than
   * generated, so it survives a restart and a database wipe. A front server
   * needs a key that means "this back", not "this boot".
   */
  host(): HostInfo {
    const seed = `${this.hostname} ${this.workspaces.getRoots().join(' ')}`;
    const hostProfile = this.getHostProfile?.();
    const desktopControl = this.getDesktopControl?.();
    const holder = this.getHolderStatus?.();
    return {
      id: crypto.createHash('sha256').update(seed).digest('base64url').slice(0, 16),
      name: shortHostname(this.hostname),
      version: this.version,
      // The range this build accepts on `/api/ws` (PA-61). Derived from the
      // protocol constants rather than restated, so the advertisement cannot
      // drift from what the handshake in `ws/index.ts` actually enforces.
      protocol: SERVER_PROTOCOL_RANGE,
      online: true,
      // Omitted rather than zero when no counter was wired in: the field means
      // "this host reports a count", and a construction without one (a test,
      // or a future embedding) should not claim nothing is running.
      ...(this.getRunningSessions ? { runningSessions: this.getRunningSessions() } : {}),
      codeServerBaseUrl: this.getCodeServerBaseUrl(),
      platform: this.platform,
      arch: process.arch,
      ...(hostProfile
        ? {
            profile: hostProfile.profile,
            profileReasons: hostProfile.profileReasons,
            processBackends: hostProfile.processBackends,
            tmuxAdoption: hostProfile.tmuxAdoption,
            systemdScope: hostProfile.systemdScope,
          }
        : {}),
      ...(desktopControl ? { desktopControl } : {}),
      ...(holder ? { holder } : {}),
    };
  }

  /** Record an explicit decision about a directory, overriding the defaults. */
  setHidden(cwd: string, hidden: boolean): void {
    setProjectVisibility(this.db, cwd, hidden);
  }

  /**
   * PA-314: Resolve git branch, commit, working-tree status (via the shared
   * TTL-cached `GitStatusTracker`), and linked worktree name for a single
   * session directory — never scanning conversations or unrelated projects.
   *
   * Walks up from a subdirectory within a configured workspace root so a
   * session started inside `<repo>/apps/server` shares the exact same cache
   * entry as `<repo>`, without ever walking outside configured roots (e.g.
   * into an unrelated `$HOME/.git`).
   */
  async gitInfoForCwd(cwd: string): Promise<SessionGitInfo | null> {
    if (!cwd || cwd.startsWith('virtual:')) return null;
    const startDir = findWorktreeRoot(cwd) ?? cwd;
    const roots = this.workspaces.getRoots();
    const rootKeys = new Set(roots.map((r) => canonicalPathKey(r)));
    const inWorkspace = (dir: string): boolean =>
      rootKeys.has(canonicalPathKey(dir)) || roots.some((root) => isContained(root, dir));
    const canWalkParents = inWorkspace(startDir);

    let candidate = startDir;
    let resolved: { gitDir: string; commonDir: string; mainRepoCwd: string | null } | null = null;
    let repoRoot: string | null = null;

    for (let depth = 0; depth < 32; depth += 1) {
      const info = await resolveGitDir(candidate);
      if (info) {
        resolved = info;
        repoRoot = candidate;
        break;
      }
      if (!canWalkParents) break;
      const parent = path.dirname(candidate);
      if (parent === candidate || !inWorkspace(parent)) break;
      candidate = parent;
    }

    if (!resolved || !repoRoot) return null;
    const [gitBranch, gitCommit, gitStatus] = await Promise.all([
      readGitBranch(repoRoot),
      readGitCommit(repoRoot),
      this.gitStatus.get(repoRoot),
    ]);
    return {
      gitBranch,
      gitStatus,
      gitCommit,
      worktreeName: resolved.mainRepoCwd ? path.basename(repoRoot) || null : null,
    };
  }

  /**
   * The home screen's "Shell" category (PA-25): every shell session, in one
   * flat, most-recent-first list.
   *
   * Its own method rather than another `ProjectInfo` in `list()`'s array,
   * because that is exactly what this replaces. A `'virtual:shell'` project
   * had to lie about six fields (`isGitRepo`, `gitBranch`, `gitStatus`,
   * `isWorkspace`, `cronJobs`, `worktrees`) to pretend a category was a
   * folder, and every consumer of the list then had to learn to skip a cwd
   * that is not a path — the picker in `CronJobEditorPage`, the containment
   * filter, the worktree fold, `clear-finished`. A separate field carries no
   * such tax.
   *
   * Deliberately *not* grouped by directory. Two shells in one repo are two
   * terminals, not a project's worth of history, and the flat list is the
   * whole point of the category; each row carries its own `cwd`/`cwdLabel`
   * so the directory is still visible where it matters.
   *
   * No disk I/O: a shell has no transcript to reconcile (nothing writes one)
   * and nothing here is hideable, so unlike `list()` this is a transform of
   * the session list it is handed plus one read-mark query (PA-165).
   */
  shells(sessions: SessionInfo[]): ShellSessionSummary[] {
    const rows: ShellSessionSummary[] = [];
    const readMarks = readChatReadMarks(this.db, 'session');
    const pinned = buildEffectiveSessionPins(readAllPinnedItems(this.db), sessions);
    // Same collapse `list()` applies, and it earns its keep here rather than
    // there: detaching and re-attaching a pane leaves several session rows
    // sharing one `adoptTargetId`, and they are one terminal.
    for (const session of representativeSessions(sessions)) {
      if (!isShellSession(session)) continue;
      rows.push({
        ...chatFromSession(session, readMarks),
        ...(isSessionPinned(pinned, session) ? { pinned: true } : {}),
        cwd: session.cwd,
        cwdLabel: this.workspaces.labelFor(session.cwd),
        adopted: session.adopted,
      });
    }
    rows.sort((a, b) => compareByRecency(chatSortKey(a), chatSortKey(b)));
    return rows;
  }

  /**
   * Every workspace directory, with whatever has happened in it.
   *
   * Directories with no chats are included rather than filtered out. They were
   * hidden originally to keep the list short, but that made the home screen a
   * history rather than a launcher: a repo you have not started work in yet was
   * invisible, which reads as "PocketAgent cannot see it" when the truth is
   * only "nothing has happened here". Build output is still hidden by the
   * default patterns, which is what actually keeps the list short.
   */
  async list(sessions: SessionInfo[], includeHidden = false): Promise<ProjectInfo[]> {
    const conversations = await this.conversations.list(this.conversationLimit);
    const removedChats = readHiddenChats(this.db);
    const visibility = new Map<string, boolean>();
    for (const [k, v] of readProjectVisibility(this.db)) {
      visibility.set(canonicalPathKey(k), v);
    }
    const readMarks = readChatReadMarks(this.db, 'session');
    const pinned = buildEffectiveSessionPins(readAllPinnedItems(this.db), sessions);
    const byCwd = new Map<string, ChatSummary[]>();
    const displayByKey = new Map<string, string>();
    const keyFor = (cwd: string, preferDisplay = false): string => {
      if (cwd === VIRTUAL_WEBHOOKS_CWD) return VIRTUAL_WEBHOOKS_CWD;
      const key = canonicalPathKey(cwd);
      if (preferDisplay || !displayByKey.has(key)) {
        displayByKey.set(key, canonicalizePath(cwd));
      }
      return key;
    };

    // A resumed session and the transcript it came from are one chat, not two.
    // The session is the live view of it, so it wins and the transcript row is
    // dropped rather than shown as a stale duplicate.
    const resumedFrom = new Set(
      sessions.map((s) => s.agentSessionId).filter((id): id is string => id !== null),
    );

    // A session's own title is fixed at creation (`Claude Code · <folder>`, or
    // whatever it was resumed with) and never updated — but Claude Code writes
    // a real, content-derived title (`ai-title`, or the opening prompt before
    // that exists) into the transcript almost as soon as the conversation
    // starts. Without this, every live chat in a folder reads identically
    // until its session row is eventually removed and it falls back to being
    // sourced from disk. `conversations` is already fetched above for the
    // resumedFrom check, so this is a map lookup, not extra I/O.
    const conversationById = new Map(conversations.map((c) => [c.id, c]));

    // Which conversations a scheduled job produced, and which jobs live in
    // which directory. Keyed on the *conversation* id rather than the session
    // id because `representativeSessions` below collapses several session rows
    // sharing one `agentSessionId` into a single chat — a session-keyed badge
    // would vanish whenever the collapse happened to pick a different row.
    const cronByConversation = readCronRunConversationIds(this.db);
    const cronByCwd = new Map<string, CronJobSummary[]>();
    for (const row of readCronJobs(this.db)) {
      const key = keyFor(row.cwd);
      const list = cronByCwd.get(key) ?? [];
      list.push({
        id: row.id,
        name: row.name,
        enabled: row.enabled === 1,
        cronExpr: row.cron_expr,
        timeZone: row.time_zone,
        nextRunAt: row.next_run_at,
        lastRunStatus: (row.last_run_status as CronRunStatus | null) ?? null,
        skipPermissionsEnabled: row.skip_permissions === 1,
      });
      cronByCwd.set(key, list);
    }

    // The same two maps for inbound webhooks. Keyed on the conversation id for
    // the same `representativeSessions` reason, which bites harder here: a
    // `per-issue` webhook deliberately maps many deliveries onto one
    // conversation, so the badge is a fact about the conversation.
    const webhookByConversation = readWebhookDeliveryConversationIds(this.db);
    const webhookByCwd = new Map<string, WebhookSummary[]>();
    for (const row of readWebhooks(this.db)) {
      let isAutoMap = false;
      try {
        const pm = JSON.parse(row.project_map_json) as unknown;
        isAutoMap = Array.isArray(pm) && pm.length > 0;
      } catch {
        isAutoMap = false;
      }
      const targetKey = isAutoMap ? VIRTUAL_WEBHOOKS_CWD : keyFor(row.cwd);
      const list = webhookByCwd.get(targetKey) ?? [];
      list.push({
        id: row.id,
        name: row.name,
        enabled: row.enabled === 1,
        type: row.type as WebhookType,
        triggerLabel: describeWebhookTrigger(row.type as WebhookType, row.filter_json),
        lastDeliveryAt: row.last_delivery_at,
        lastDeliveryStatus: (row.last_delivery_status as WebhookDeliveryStatus | null) ?? null,
        skipPermissionsEnabled: row.skip_permissions === 1,
      });
      webhookByCwd.set(targetKey, list);
    }

    // PA-75: Provenance for planner-spawned subagents. Keyed on conversation id
    // and session id. Suppress links to soft-deleted planner chats held in the
    // recycle bin so coding rows do not point at 404 targets until restored.
    const plannerChatByConversation = readPlannerChatConversationIds(this.db);
    const plannerChatBySession = readPlannerChatSessionIds(this.db);
    const deletedPlannerChats = readDeletedPlannerChatIds(this.db);
    // PA-118: provenance for MCP-started chats — by conversation (the badge's
    // key, for the `representativeSessions` reason above) and by session, for
    // a session whose agent has not reported its conversation id yet.
    const mcpByConversation = readMcpConversationClients(this.db);
    const mcpBySession = new Map(
      readMcpOwnedTargets(this.db, 'session').map((row) => [row.target_id, row.client_label]),
    );

    // A non-forked resume keeps writing to the same transcript, but
    // `SessionManager.create` still mints a brand-new session row every time
    // (finished rows are kept, not reused) — so resuming the same chat
    // repeatedly leaves several rows sharing one `agentSessionId`. Those are
    // one conversation, not several: collapse each group to whichever row is
    // actually "now" for it before turning rows into chats.
    for (const session of representativeSessions(sessions)) {
      // A shell session is not a chat in a folder — it is a row in the "Shell"
      // category, composed separately by `shells()` below. Skipping it here is
      // what stops it appearing twice, and is why a directory whose only
      // activity was a shell no longer gets a project card of its own.
      if (isShellSession(session)) continue;
      const isAlive = !TERMINAL.has(session.status);
      if (isAlive) {
        // A live session must never be hidden. Furthermore, if this conversation
        // was previously hidden while finished, resuming it or starting a new run
        // revives it — so unhide it permanently.
        if (session.agentSessionId && removedChats.has(session.agentSessionId)) {
          unhideChat(this.db, session.agentSessionId);
          removedChats.delete(session.agentSessionId);
        }
        if (removedChats.has(session.id)) {
          unhideChat(this.db, session.id);
          removedChats.delete(session.id);
        }
      } else if (
        (session.agentSessionId && removedChats.has(session.agentSessionId)) ||
        removedChats.has(session.id)
      ) {
        continue;
      }
      const liveConversation = session.agentSessionId
        ? conversationById.get(session.agentSessionId)
        : undefined;
      const rawPlannerChatId =
        (session.agentSessionId ? plannerChatByConversation.get(session.agentSessionId) : null) ??
        session.plannerChatId ??
        plannerChatBySession.get(session.id) ??
        null;
      const plannerChatId =
        rawPlannerChatId && !deletedPlannerChats.has(rawPlannerChatId) ? rawPlannerChatId : null;
      push(byCwd, keyFor(session.cwd), {
        ...chatFromSession(
          session,
          readMarks,
          liveConversation?.title,
          session.agentSessionId ? (cronByConversation.get(session.agentSessionId) ?? null) : null,
          session.agentSessionId
            ? (webhookByConversation.get(session.agentSessionId) ?? null)
            : null,
          plannerChatId,
        ),
        ...(isSessionPinned(pinned, session) ? { pinned: true } : {}),
        mcpClient:
          (session.agentSessionId ? mcpByConversation.get(session.agentSessionId) : undefined) ??
          mcpBySession.get(session.id) ??
          null,
      });
    }

    // Every configured directory gets a place, even an empty one.
    for (const entry of await this.workspaces.list()) {
      const key = keyFor(entry.path, true);
      if (!byCwd.has(key)) byCwd.set(key, []);
    }

    // So does every directory a scheduled job points at. A job is visible from
    // the moment it is saved — the whole point of showing it here is to see
    // what is *going* to happen — and a job configured in a subdirectory that
    // has no chats yet would otherwise have no row to hang from and silently
    // disappear until its first run. Containment is still enforced below, so
    // this cannot conjure a project outside every added folder.
    for (const key of cronByCwd.keys()) {
      if (!byCwd.has(key)) byCwd.set(key, []);
    }

    // And every directory a webhook points at, for the same reason and more so:
    // a webhook may never fire at all, so waiting for a first delivery to give
    // it a row would hide the one case worth looking at.
    for (const key of webhookByCwd.keys()) {
      if (key === VIRTUAL_WEBHOOKS_CWD) continue;
      if (!byCwd.has(key)) byCwd.set(key, []);
    }

    // And every working tree something is queued on (PA-11). A queue can form
    // on a per-component worktree whose first delivery is still running, so
    // that tree may have no chat of its own yet — and a queue nobody can see is
    // indistinguishable from work that was silently dropped, which is precisely
    // what this feature exists to avoid.
    const queuedByTree = new Map<string, QueuedRunSummary[]>();
    for (const [tree, items] of this.getQueuedWork()) {
      const key = keyFor(tree);
      queuedByTree.set(key, [...(queuedByTree.get(key) ?? []), ...items]);
      if (!byCwd.has(key)) byCwd.set(key, []);
    }

    for (const conversation of conversations) {
      if (resumedFrom.has(conversation.id)) continue;
      // Removed from the list by the user. The transcript is still on disk and
      // still resumable from a terminal; it just stops being offered here.
      if (removedChats.has(conversation.id)) continue;
      push(byCwd, keyFor(conversation.cwd), {
        id: conversation.id,
        sessionId: null,
        conversationId: conversation.id,
        title: conversation.title,
        agent: 'claude',
        agentDisplayName: 'Claude Code',
        transport: null,
        status: null,
        live: false,
        updatedAt: conversation.updatedAt,
        messageCount: conversation.messageCount,
        directoryBusy: conversation.directoryBusy,
        // A disk-only transcript has no live session, so nothing to be busy about.
        busySince: null,
        // A disk-only transcript is a Claude conversation, never an adopted pane.
        adoptTargetId: null,
        cronJobId: cronByConversation.get(conversation.id) ?? null,
        webhookId: webhookByConversation.get(conversation.id) ?? null,
        plannerChatId: plannerChatByConversation.get(conversation.id) ?? null,
        mcpClient: mcpByConversation.get(conversation.id) ?? null,
        rateLimit: null,
        ...(pinned.conversations.has(conversation.id) ? { pinned: true } : {}),
      });
    }

    const roots = this.workspaces.getRoots();
    const added = new Set(roots.map((r) => canonicalPathKey(r)));
    const noteVaultPaths = new Set([...this.getNoteVaultPaths()].map((p) => canonicalPathKey(p)));
    // `mainRepoCwd` rides along with each draft only long enough to decide
    // where it belongs; it is stripped before anything is returned.
    const drafts: (ProjectInfo & { mainRepoCwd: string | null })[] = [];

    if (webhookByCwd.has(VIRTUAL_WEBHOOKS_CWD)) {
      const virtualWebhooks = webhookByCwd.get(VIRTUAL_WEBHOOKS_CWD) ?? [];
      if (virtualWebhooks.length > 0) {
        drafts.push({
          cwd: VIRTUAL_WEBHOOKS_CWD,
          name: 'Webhooks',
          workspaceLabel: 'Webhooks',
          isGitRepo: false,
          gitBranch: null,
          gitStatus: null,
          gitCommit: null,
          hidden: false,
          isWorkspace: true,
          chats: [],
          subagents: [],
          cronJobs: [],
          webhooks: virtualWebhooks,
          // A routed webhook's queue belongs to the directory it is waiting on,
          // which is a real one — never to this synthetic grouping row.
          queued: [],
          worktrees: [],
          mainRepoCwd: null,
        });
      }
    }

    // Re-map any chat cwd that lives inside a worktree subdirectory (e.g.
    // `<main>/.worktrees/<slug>/apps/server`) to the actual worktree root so
    // it doesn't spawn phantom worktrees named after subdirectories.
    for (const key of Array.from(byCwd.keys())) {
      if (key === VIRTUAL_WEBHOOKS_CWD) continue;
      const display = displayByKey.get(key) ?? key;
      const wtRoot = findWorktreeRoot(display);
      if (wtRoot) {
        const wtKey = keyFor(wtRoot);
        if (wtKey !== key) {
          const list = byCwd.get(key) ?? [];
          const targetList = byCwd.get(wtKey) ?? [];
          targetList.push(...list);
          byCwd.set(wtKey, targetList);
          byCwd.delete(key);
        }
      }
    }

    // Ensure that if any worktree (live or deleted) has chats, its main checkout
    // directory is also considered for drafts so the worktree can fold into it.
    for (const key of Array.from(byCwd.keys())) {
      if (key === VIRTUAL_WEBHOOKS_CWD) continue;
      const display = displayByKey.get(key) ?? key;
      const mainCwd = await findMainRepoCwd(display);
      if (mainCwd) {
        const mainKey = keyFor(mainCwd);
        if (!byCwd.has(mainKey)) {
          byCwd.set(mainKey, []);
        }
      }
    }

    for (const [key, chats] of byCwd) {
      if (key === VIRTUAL_WEBHOOKS_CWD) continue;
      const cwd = displayByKey.get(key) ?? key;
      // A project is a folder you added, or a directory inside one. Chats in a
      // directory that is no longer either are not shown: "remove this folder"
      // has to actually remove it, and a folder with history in it is exactly
      // the case where doing nothing would look broken. Nothing is deleted —
      // adding the folder back brings its chats back with it.
      if (!added.has(key) && !roots.some((root) => isContained(root, cwd))) continue;

      const mainRepoCwd = await findMainRepoCwd(cwd);
      // PA-188: Vaults (and any subfolder or linked worktree inside them) are
      // registered in `WorkspaceRegistry` so coding agents, containment and
      // worktrees work unchanged, but they belong in the Notes category rather
      // than the Projects list.
      const isInsideNoteVault = (candidate: string): boolean => {
        if (noteVaultPaths.has(canonicalPathKey(candidate))) return true;
        for (const vaultPath of noteVaultPaths) {
          if (isContained(vaultPath, candidate)) return true;
        }
        return false;
      };
      if (isInsideNoteVault(cwd) || (mainRepoCwd !== null && isInsideNoteVault(mainRepoCwd))) continue;

      const hidden = isHidden(cwd, visibility);
      if (hidden && !includeHidden) continue;
      chats.sort((a, b) => compareByRecency(chatSortKey(a), chatSortKey(b)));
      const regularChats = chats.filter((c) => c.plannerChatId === null);
      const subagentChats = chats.filter((c) => c.plannerChatId !== null);
      const isRepo = await isGitRepo(cwd);
      const exists = isRepo || (await pathExists(cwd));
      drafts.push({
        cwd,
        name: path.basename(cwd) || cwd,
        workspaceLabel: this.workspaces.labelFor(cwd),
        isGitRepo: isRepo,
        gitBranch: await readGitBranch(cwd),
        // Only spawns `git status` for a directory already known to be a
        // repo — an empty/non-repo folder never pays for the attempt.
        gitStatus: isRepo ? await this.gitStatus.get(cwd) : null,
        gitCommit: isRepo ? await readGitCommit(cwd) : null,
        hidden,
        isWorkspace: added.has(key),
        chats: regularChats,
        subagents: subagentChats,
        cronJobs: cronByCwd.get(key) ?? [],
        webhooks: webhookByCwd.get(key) ?? [],
        // PA-27: the same "one chat, not two" rule `resumedFrom` applies above
        // for a resumed session — a `per-issue` waiter that names a
        // conversation already sitting in `chats` is that conversation's next
        // turn, not a second one, so the placeholder is dropped in favour of
        // the chat row it will resume.
        queued: (queuedByTree.get(key) ?? []).filter(
          (item) =>
            item.resumesConversationId === null ||
            !chats.some((c) => c.conversationId === item.resumesConversationId),
        ),
        worktrees: [],
        mainRepoCwd,
        ...(!exists ? { isDeleted: true } : {}),
      });
    }

    // Fold a linked worktree into its main checkout's card rather than
    // listing it as an unrelated project — see the doc comment on
    // `ProjectInfo.worktrees`. Only worktrees whose main checkout is itself
    // visible get folded; one that points at a hidden or never-added
    // directory has nowhere to nest and is shown as its own top-level row
    // instead, same as before this grouping existed.
    const draftsByCwd = new Map(drafts.map((d) => [canonicalPathKey(d.cwd), d]));
    const projects: ProjectInfo[] = [];
    for (const draft of drafts) {
      const { mainRepoCwd, ...info } = draft;
      const parent = mainRepoCwd ? draftsByCwd.get(canonicalPathKey(mainRepoCwd)) : undefined;
      if (parent) parent.worktrees.push(info);
      else projects.push(info);
    }
    for (const project of projects) {
      project.worktrees.sort((a, b) => {
        const aDel = Boolean(a.isDeleted);
        const bDel = Boolean(b.isDeleted);
        if (aDel !== bDel) return aDel ? 1 : -1;
        return a.name.localeCompare(b.name);
      });
    }

    // Anything with work in it first, most recent at the top; then the rest
    // alphabetically. An empty directory has no timestamp to sort by, and
    // ordering those by chance would make the list shuffle between polls.
    // Projects whose top chat is mid-turn bucket above idle ones and sort
    // among themselves by `busySince` — see `chatSortKey` for why. A folded
    // worktree's own activity counts too: it would be backwards for a card to
    // sink to the bottom while a worktree nested inside it is mid-turn.
    projects.sort((a, b) => {
      const cmp = compareByRecency(projectSortKey(a), projectSortKey(b));
      if (cmp !== 0) return cmp;
      return a.workspaceLabel.localeCompare(b.workspaceLabel);
    });
    return projects;
  }

  /**
   * PA-191 (Notes 4): Coding-agent chats belonging to a single target directory
   * (and optionally its linked git worktrees), reusing the exact same session
   * collapse, hidden-chat filter, disk-transcript merge, provenance badges, and
   * PA-165 read-mark attention derivation as `list()`.
   *
   * Exists because `list()` deliberately excludes registered Notes vaults from
   * the Projects tree, so a vault's side-panel chat needs a dedicated lookup
   * without duplicating any reconciliation logic.
   */
  async listChatsForCwd(
    sessions: SessionInfo[],
    targetCwd: string,
    opts: { includeWorktrees?: boolean; structuredOnly?: boolean } = {},
  ): Promise<NoteVaultCodingChat[]> {
    const includeWorktrees = opts.includeWorktrees ?? true;
    const structuredOnly = opts.structuredOnly ?? false;
    const targetKey = canonicalPathKey(targetCwd);

    const cwdMatchCache = new Map<string, { matched: boolean; effectiveCwd: string; isWorktree: boolean }>();
    const matchCwd = async (
      rawCwd: string,
    ): Promise<{ matched: boolean; effectiveCwd: string; isWorktree: boolean }> => {
      const cacheKey = canonicalPathKey(rawCwd);
      const cached = cwdMatchCache.get(cacheKey);
      if (cached) return cached;
      const wtRoot = findWorktreeRoot(rawCwd);
      const effectiveCwd = wtRoot ?? rawCwd;
      const effectiveKey = canonicalPathKey(effectiveCwd);
      if (effectiveKey === targetKey) {
        const res = { matched: true, effectiveCwd, isWorktree: false };
        cwdMatchCache.set(cacheKey, res);
        return res;
      }
      if (includeWorktrees) {
        const mainCwd = await findMainRepoCwd(effectiveCwd);
        if (mainCwd) {
          const mainKey = canonicalPathKey(mainCwd);
          if (mainKey === targetKey) {
            const res = { matched: true, effectiveCwd, isWorktree: true };
            cwdMatchCache.set(cacheKey, res);
            return res;
          }
        }
      }
      const res = { matched: false, effectiveCwd, isWorktree: false };
      cwdMatchCache.set(cacheKey, res);
      return res;
    };

    const conversations = await this.conversations.list(this.conversationLimit);
    const removedChats = readHiddenChats(this.db);
    const readMarks = readChatReadMarks(this.db, 'session');
    const pinned = buildEffectiveSessionPins(readAllPinnedItems(this.db), sessions);
    const conversationById = new Map(conversations.map((c) => [c.id, c]));

    const cronByConversation = readCronRunConversationIds(this.db);
    const webhookByConversation = readWebhookDeliveryConversationIds(this.db);
    const plannerChatByConversation = readPlannerChatConversationIds(this.db);
    const plannerChatBySession = readPlannerChatSessionIds(this.db);
    const deletedPlannerChats = readDeletedPlannerChatIds(this.db);
    const mcpByConversation = readMcpConversationClients(this.db);
    const mcpBySession = new Map(
      readMcpOwnedTargets(this.db, 'session').map((row) => [row.target_id, row.client_label]),
    );

    const branchByCwd = new Map<string, string | null>();
    const getBranch = async (cwd: string): Promise<string | null> => {
      const key = canonicalPathKey(cwd);
      if (branchByCwd.has(key)) return branchByCwd.get(key) ?? null;
      const branch = await readGitBranch(cwd);
      branchByCwd.set(key, branch);
      return branch;
    };

    // Track conversations represented by an included session OR currently live
    // in a terminal session (so we never offer a disk-only resume row that
    // would collide with a running terminal on the same transcript).
    const resumedFrom = new Set<string>();
    const results: NoteVaultCodingChat[] = [];

    for (const session of representativeSessions(sessions)) {
      if (isShellSession(session)) continue;
      const match = await matchCwd(session.cwd);
      if (!match.matched) continue;

      const isAlive = !TERMINAL.has(session.status);
      if (structuredOnly && session.transport === 'terminal') {
        if (isAlive && session.agentSessionId) {
          resumedFrom.add(session.agentSessionId);
        }
        continue;
      }

      if (isAlive) {
        if (session.agentSessionId && removedChats.has(session.agentSessionId)) {
          unhideChat(this.db, session.agentSessionId);
          removedChats.delete(session.agentSessionId);
        }
        if (removedChats.has(session.id)) {
          unhideChat(this.db, session.id);
          removedChats.delete(session.id);
        }
      } else if (
        (session.agentSessionId && removedChats.has(session.agentSessionId)) ||
        removedChats.has(session.id)
      ) {
        // Hidden finished session should not leak back via its disk transcript.
        if (session.agentSessionId) resumedFrom.add(session.agentSessionId);
        continue;
      }

      if (session.agentSessionId) {
        resumedFrom.add(session.agentSessionId);
      }

      const liveConversation = session.agentSessionId
        ? conversationById.get(session.agentSessionId)
        : undefined;
      const rawPlannerChatId =
        (session.agentSessionId ? plannerChatByConversation.get(session.agentSessionId) : null) ??
        session.plannerChatId ??
        plannerChatBySession.get(session.id) ??
        null;
      const plannerChatId =
        rawPlannerChatId && !deletedPlannerChats.has(rawPlannerChatId) ? rawPlannerChatId : null;

      const summary = chatFromSession(
        session,
        readMarks,
        liveConversation?.title,
        session.agentSessionId ? (cronByConversation.get(session.agentSessionId) ?? null) : null,
        session.agentSessionId ? (webhookByConversation.get(session.agentSessionId) ?? null) : null,
        plannerChatId,
      );

      results.push({
        ...summary,
        ...(isSessionPinned(pinned, session) ? { pinned: true } : {}),
        mcpClient:
          (session.agentSessionId ? mcpByConversation.get(session.agentSessionId) : undefined) ??
          mcpBySession.get(session.id) ??
          null,
        cwd: match.effectiveCwd,
        worktreeBranch: match.isWorktree ? await getBranch(match.effectiveCwd) : null,
      });
    }

    for (const conversation of conversations) {
      if (resumedFrom.has(conversation.id)) continue;
      if (removedChats.has(conversation.id)) continue;
      const match = await matchCwd(conversation.cwd);
      if (!match.matched) continue;
      results.push({
        id: conversation.id,
        sessionId: null,
        conversationId: conversation.id,
        title: conversation.title,
        agent: 'claude',
        agentDisplayName: 'Claude Code',
        transport: null,
        status: null,
        live: false,
        updatedAt: conversation.updatedAt,
        messageCount: conversation.messageCount,
        directoryBusy: conversation.directoryBusy,
        busySince: null,
        adoptTargetId: null,
        cronJobId: cronByConversation.get(conversation.id) ?? null,
        webhookId: webhookByConversation.get(conversation.id) ?? null,
        plannerChatId: plannerChatByConversation.get(conversation.id) ?? null,
        mcpClient: mcpByConversation.get(conversation.id) ?? null,
        rateLimit: null,
        ...(pinned.conversations.has(conversation.id) ? { pinned: true } : {}),
        cwd: match.effectiveCwd,
        worktreeBranch: match.isWorktree ? await getBranch(match.effectiveCwd) : null,
      });
    }

    results.sort((a, b) => {
      const aApproval = a.awaitingApproval ? 1 : 0;
      const bApproval = b.awaitingApproval ? 1 : 0;
      if (aApproval !== bApproval) return bApproval - aApproval;
      return compareByRecency(chatSortKey(a), chatSortKey(b));
    });

    return results;
  }
}

/**
 * Visible unless the user said otherwise, or it looks like build output.
 *
 * An explicit decision always wins, in either direction: someone who unhides
 * `dist` means it, and the default patterns must not quietly re-hide it.
 */
export function isHidden(cwd: string, visibility: Map<string, boolean>): boolean {
  const explicit = visibility.get(cwd) ?? visibility.get(canonicalPathKey(cwd));
  if (explicit !== undefined) return explicit;
  return AUTO_HIDDEN_DIRS.has(path.basename(cwd));
}

function push(map: Map<string, ChatSummary[]>, cwd: string, chat: ChatSummary): void {
  const existing = map.get(cwd);
  if (existing) existing.push(chat);
  else map.set(cwd, [chat]);
}

/**
 * The one-line trigger description on a project-tree row.
 *
 * Parses `filter_json` here rather than taking a `WebhookService` dependency:
 * `ProjectService` is constructed before it, and a summary label is not worth
 * inverting that order for. A filter we cannot read simply describes itself as
 * unfiltered, which is what the row literally says.
 */
function describeWebhookTrigger(type: WebhookType, filterJson: string): string {
  try {
    const raw = JSON.parse(filterJson);
    if (type === 'bamboo') {
      const parsed = BambooWebhookFilter.safeParse(raw);
      return describeBambooFilter(parsed.success ? parsed.data : {});
    }
    if (type === 'forgejo-actions') {
      const parsed = ForgejoActionsWebhookFilter.safeParse(raw);
      return describeForgejoActionsFilter(parsed.success ? parsed.data : {});
    }
    if (type === 'forgejo-issue') {
      const parsed = ForgejoIssueWebhookFilter.safeParse(raw);
      return describeForgejoIssueFilter(parsed.success ? parsed.data : {});
    }
    const parsed = JiraWebhookFilter.safeParse(raw);
    return describeJiraFilter(parsed.success ? parsed.data : {});
  } catch {
    if (type === 'bamboo') return describeBambooFilter({});
    if (type === 'forgejo-actions') return describeForgejoActionsFilter({});
    if (type === 'forgejo-issue') return describeForgejoIssueFilter({});
    return describeJiraFilter({});
  }
}

function chatFromSession(
  session: SessionInfo,
  readMarks: ReadMarks,
  transcriptTitle?: string,
  cronJobId: string | null = null,
  webhookId: string | null = null,
  plannerChatId: string | null = null,
): ChatSummary {
  return {
    id: session.id,
    sessionId: session.id,
    conversationId: session.agentSessionId,
    cronJobId,
    webhookId,
    plannerChatId: plannerChatId ?? session.plannerChatId ?? null,
    title: transcriptTitle ?? session.title,
    agent: session.agent,
    agentDisplayName: session.agentDisplayName,
    transport: session.transport,
    status: session.status,
    live: !TERMINAL.has(session.status),
    ...(session.resuming
      ? { resuming: true, resumingReason: session.resumingReason ?? null }
      : {}),
    // A session that has never produced output still deserves its creation
    // time, or a brand new chat sorts to the bottom.
    updatedAt: sessionUpdatedAt(session),
    messageCount: null,
    directoryBusy: false,
    busySince: session.busySince,
    adoptTargetId: session.adoptTargetId,
    adoptSessionName: session.adoptSessionName ?? null,
    rateLimit: session.rateLimit,
    ...sessionAttention(session, readMarks),
  };
}

/**
 * Sort key for a chat/project row. While a session is mid-turn, `updatedAt`
 * (backed by `lastActivityAt`) ticks on every streamed chunk — sorting on it
 * directly made the list reorder several times a second whenever two agents
 * in different projects were both producing output at once. `busySince` only
 * moves at turn boundaries, so two concurrently-busy rows hold a fixed
 * relative order for the life of their turn; busy rows bucket above idle
 * ones, which keep sorting by `updatedAt` as before.
 */
function chatSortKey(chat: ChatSummary): { busy: boolean; ts: number } {
  return chat.busySince != null ? { busy: true, ts: chat.busySince } : { busy: false, ts: chat.updatedAt };
}

function compareByRecency(a: { busy: boolean; ts: number }, b: { busy: boolean; ts: number }): number {
  if (a.busy !== b.busy) return a.busy ? -1 : 1;
  return b.ts - a.ts;
}

/**
 * A project's sort key is the best (busiest, then most recent) key among its
 * own top chat and each folded worktree's top chat — each of those lists is
 * already sorted by `chatSortKey`, so only the first of each needs checking.
 */
function projectSortKey(project: ProjectInfo): { busy: boolean; ts: number } {
  const tops = [
    project.chats[0],
    project.subagents[0],
    ...project.worktrees.flatMap((w) => [w.chats[0], w.subagents[0]]),
  ].filter((c): c is ChatSummary => c !== undefined);
  if (tops.length === 0) return { busy: false, ts: 0 };
  return tops.map(chatSortKey).reduce((best, k) => (compareByRecency(k, best) < 0 ? k : best));
}

/**
 * One row per session, but one chat per underlying conversation — or, for an
 * adopted terminal session, per tmux pane.
 *
 * Sessions with neither an `agentSessionId` nor an `adoptTargetId` (not yet
 * reported, or a plain non-adopted terminal) pass through unchanged — there
 * is nothing to group them by. Sessions that share a group key are collapsed
 * to a single representative: the live one if any of the group is still
 * running (there should be at most one, but a race is cheaper to tolerate
 * than to prevent), otherwise whichever was touched most recently. The rest
 * are superseded history for the same conversation or pane, not chats of
 * their own.
 *
 * The tmux case is what makes repeatedly detaching and re-attaching to the
 * same pane from the Shell dialog read as one chat instead of a fresh one
 * every time: `adoptTargetId` is the pane's own stable id
 * (`AdoptableTarget.id`), persisted on the row rather than only used
 * transiently to resolve the attach request, so it survives across the
 * several session rows one pane accumulates over its life the same way
 * `agentSessionId` already does for a resumed conversation.
 */
function representativeSessions(sessions: SessionInfo[]): SessionInfo[] {
  const groups = new Map<string, SessionInfo[]>();
  const ungrouped: SessionInfo[] = [];
  for (const session of sessions) {
    const key = groupKey(session);
    if (!key) {
      ungrouped.push(session);
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(session);
    else groups.set(key, [session]);
  }

  const representatives = ungrouped;
  for (const group of groups.values()) {
    // A single-element group reduces to itself; only a real duplicate group
    // needs the live/resuming-vs-most-recent choice below (PA-199 Rule A).
    const active = group.filter((s) => !TERMINAL.has(s.status) || s.resuming === true);
    const candidates = active.length > 0 ? active : group;
    representatives.push(
      candidates.reduce((latest, s) =>
        sessionUpdatedAt(s) > sessionUpdatedAt(latest) ? s : latest,
      ),
    );
  }
  return representatives;
}

/**
 * What ties several session rows back to the same underlying conversation or
 * tmux pane. Namespaced so the two id spaces (an agent's own conversation ids
 * vs. tmux's pane hashes) can never collide if they ever happened to match.
 */
function groupKey(session: SessionInfo): string | null {
  if (session.agentSessionId) return `agent:${session.agentSessionId}`;
  if (session.adopted && session.adoptTargetId) return `adopt:${session.adoptTargetId}`;
  return null;
}

function sessionUpdatedAt(session: SessionInfo): number {
  return session.lastActivityAt ?? session.startedAt ?? session.createdAt;
}

const TERMINAL = new Set(['exited', 'killed', 'error', 'interrupted']);

/**
 * Where a directory's git metadata actually lives, and whether it is a linked
 * worktree of some other checkout.
 *
 * `.git` is usually a directory. In a worktree (or a submodule) it is instead
 * a *file* containing `gitdir: <path>` — the worktree-creation feature makes
 * this the common case for anything under `.worktrees/`, not a rare one, so
 * it is followed one level rather than treated as "not a repo". A worktree's
 * target looks like `<main>/.git/worktrees/<name>`; a submodule's looks like
 * `<super>/.git/modules/<name>` — same indirection mechanism, different
 * meaning, so the parent directory's name (`worktrees` vs. anything else) is
 * what tells them apart, not just the fact that `.git` was a file.
 */
async function resolveGitDir(
  dir: string,
): Promise<{ gitDir: string; commonDir: string; mainRepoCwd: string | null } | null> {
  const gitPath = path.join(dir, '.git');
  let stat;
  try {
    stat = await fs.stat(gitPath);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return { gitDir: gitPath, commonDir: gitPath, mainRepoCwd: null };

  let indirection: string;
  try {
    indirection = await fs.readFile(gitPath, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(indirection.trim());
  if (!match?.[1]) return null;
  const gitDir = path.resolve(dir, match[1].trim());

  let commonDir = gitDir;
  try {
    const c = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
    commonDir = path.resolve(gitDir, c);
  } catch {
    commonDir = path.dirname(path.dirname(gitDir));
  }

  const worktreesDir = path.dirname(gitDir);
  const dotGit = path.dirname(worktreesDir);
  const mainRepoCwd =
    path.basename(worktreesDir) === 'worktrees' && path.basename(dotGit) === '.git'
      ? canonicalizePath(path.dirname(dotGit))
      : null;
  return { gitDir, commonDir, mainRepoCwd };
}

/**
 * Current branch, read from `.git/HEAD` rather than by running git.
 *
 * Spawning a process per project on every poll of the home screen is a real
 * cost, and the file is a one-line read. A detached HEAD has no branch name, so
 * it reports null rather than a bare commit hash nobody recognizes.
 */
export async function readGitBranch(dir: string): Promise<string | null> {
  const info = await resolveGitDir(dir);
  if (!info) return null;

  let head: string;
  try {
    head = await fs.readFile(path.join(info.gitDir, 'HEAD'), 'utf8');
  } catch {
    return null;
  }
  const branchMatch = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim());
  return branchMatch?.[1]?.trim() || null;
}

/**
 * Current commit hash (first 7 characters), read from `.git/HEAD` and refs
 * without spawning git.
 */
export async function readGitCommit(dir: string): Promise<string | null> {
  const info = await resolveGitDir(dir);
  if (!info) return null;

  let head: string;
  try {
    head = (await fs.readFile(path.join(info.gitDir, 'HEAD'), 'utf8')).trim();
  } catch {
    return null;
  }

  if (/^[0-9a-fA-F]{40,64}$/.test(head)) {
    return head.slice(0, 7);
  }

  const branchMatch = /^ref:\s*(refs\/heads\/.+)$/m.exec(head);
  if (!branchMatch?.[1]) return null;
  const refPath = branchMatch[1].trim();

  for (const base of [info.gitDir, info.commonDir]) {
    try {
      const loose = (await fs.readFile(path.join(base, refPath), 'utf8')).trim();
      if (/^[0-9a-fA-F]{40,64}$/.test(loose)) {
        return loose.slice(0, 7);
      }
    } catch {
      // Loose ref not found in this directory
    }
  }

  for (const base of [info.gitDir, info.commonDir]) {
    try {
      const packed = await fs.readFile(path.join(base, 'packed-refs'), 'utf8');
      const lines = packed.split('\n');
      for (const line of lines) {
        if (line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, ref] = line.trim().split(/\s+/);
        if (ref === refPath && sha && /^[0-9a-fA-F]{40,64}$/.test(sha)) {
          return sha.slice(0, 7);
        }
      }
    } catch {
      // packed-refs not found
    }
  }

  return null;
}


/**
 * The main checkout's working directory, when `dir` is a linked git worktree
 * of it. Null for a main checkout, a bare/absent repo, or a submodule — see
 * `resolveGitDir` for how a worktree is told apart from a submodule.
 */
export async function findMainRepoCwd(dir: string): Promise<string | null> {
  const info = await resolveGitDir(dir);
  if (info?.mainRepoCwd) return info.mainRepoCwd;
  // Fallback for worktrees that no longer exist on disk (e.g. deleted worktree
  // whose chats are still retained). Standard worktrees are nested at `<main>/.worktrees/<slug>`.
  const wtRoot = findWorktreeRoot(dir);
  if (wtRoot !== null) {
    const candidateMain = path.dirname(path.dirname(wtRoot));
    if (await isGitRepo(candidateMain)) {
      return canonicalizePath(candidateMain);
    }
  }
  return null;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await fs.stat(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/** `stone-dev01.internal.example.com` -> `stone-dev01`. */
function shortHostname(hostname: string): string {
  return hostname.split('.')[0] || hostname;
}
