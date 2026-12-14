import {
  CiPushSessionRoutingConfig,
  type AgentBuildWatch,
} from '@pocketagent/protocol';
import type { AgentRegistry } from '../agents/registry.js';
import {
  countRecentChainPushRoutedFailures,
  countRecentPushRoutedFailures,
  readLastPushRoutedRecoveryAt,
  type Db,
} from '../db/index.js';
import { execSafeGit } from '../git/safe-git.js';
import { treeRootOf } from '../git/worktree-paths.js';
import { structuredAgentProblem } from '../routes/shared.js';
import type { SessionManager, StructuredLikeSession } from '../sessions/manager.js';
import { WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';

const GIT_BRANCH_TIMEOUT_MS = 3_000;
const SESSION_RETRY_WINDOW_MS = 2 * 60 * 60 * 1000;
const CHAIN_RETRY_WINDOW_MS = 30 * 60 * 1000;

export type GitBranchResolution =
  | { ok: true; branch: string }
  | { ok: false; detached: boolean };

export interface PushRoutingEvaluationDeps {
  db: Db;
  sessions: SessionManager;
  agents: AgentRegistry;
  workspaces: WorkspaceRegistry;
  resumingSessionFor: (
    idOrConversationId: string,
  ) => { sessionId: string; cwd: string; treeRoot: string } | null;
  resolveBranch?: (cwd: string) => Promise<GitBranchResolution>;
}

export interface PriorPushRoutedTarget {
  sessionId: string | null;
  agentSessionId: string | null;
  watchId: string | null;
  pushedAt: number | null;
  cwd: string | null;
  branch: string | null;
}

export interface PushRoutingEvaluationInput {
  config: CiPushSessionRoutingConfig;
  webhookId: string;
  webhookSkipPermissions: boolean;
  subjectKey: string;
  deliveryId: string;
  routeHostId: string | null;
  buildState: 'Failed' | 'Recovered' | 'Successful';
  /** Short identifier for human-readable fallback messages (e.g. "commit abc12345" or "build PROJ-12"). */
  buildLabel: string;
  /** Expected git branch from the build payload (if carried). */
  expectedBranch: string | null;
  /** Attributed push watch from `ci_watches`, or `null` when unmatched. */
  watch: AgentBuildWatch | null;
  /** Prior push-routed failure target for `Recovered` / `Successful` confirmations. */
  priorFailureTarget?: PriorPushRoutedTarget | null;
  now: number;
  deps: PushRoutingEvaluationDeps;
}

export type PushSessionRoutingDecision =
  | {
      eligible: true;
      watchId: string | null;
      pushedAt: number | null;
      targetKind: 'live' | 'resuming' | 'resumable';
      sessionId: string;
      agentSessionId: string | null;
      agent: string;
      cwd: string;
      treeRoot: string;
      skipPermissionsEnabled: boolean;
      busy: boolean;
    }
  | {
      eligible: false;
      watchId: string | null;
      reason: string;
    };

/**
 * Parse and validate `webhooks.push_session_routing_json`.
 * Returns `null` when absent or malformed.
 */
export function parsePushSessionRoutingConfig(
  raw: string | null | undefined,
): CiPushSessionRoutingConfig | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const res = CiPushSessionRoutingConfig.safeParse(parsed);
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

/**
 * Normalize an optional `CiPushSessionRoutingConfig` by applying protocol defaults.
 */
export function normalizePushSessionRoutingConfig(
  cfg?: CiPushSessionRoutingConfig | null,
): CiPushSessionRoutingConfig {
  return CiPushSessionRoutingConfig.parse(cfg ?? {});
}

/**
 * Resolve the current checked-out git branch in `cwd` using `git rev-parse
 * --abbrev-ref HEAD` (no shell, 3 s timeout). Detached `HEAD` returns
 * `{ ok: false, detached: true }`.
 */
export async function resolveCurrentGitBranch(cwd: string): Promise<GitBranchResolution> {
  try {
    const { stdout } = await execSafeGit(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      timeout: GIT_BRANCH_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    const branch = stdout.trim();
    if (!branch) return { ok: false, detached: false };
    if (branch === 'HEAD') return { ok: false, detached: true };
    return { ok: true, branch };
  } catch {
    return { ok: false, detached: false };
  }
}

/**
 * PA-301: Evaluate all 7 safety/freshness guardrails to decide whether an
 * inbound CI webhook delivery may be routed directly to the pushing coding
 * session, or must fall back to normal webhook dispatch with an explicit reason.
 *
 * Invariants enforced here:
 * - Local-host only (`routeHostId === null`).
 * - Coding sessions only (`chatKind === 'session'`, `transport === 'structured'`).
 * - Containment checked via `workspaces.resolveWorkspacePath` (`fs.realpath` + `path.relative`).
 * - Never mutates `skipPermissionsEnabled` on an existing session.
 */
export async function evaluatePushSessionRouting(
  input: PushRoutingEvaluationInput,
): Promise<PushSessionRoutingDecision> {
  const { config, webhookId, webhookSkipPermissions, subjectKey, deliveryId, routeHostId, buildState, buildLabel, expectedBranch, watch, priorFailureTarget, now, deps } = input;
  const resolveBranch = deps.resolveBranch ?? resolveCurrentGitBranch;

  // 0. Local-host only in v1.
  if (routeHostId !== null) {
    return {
      eligible: false,
      watchId: watch?.id ?? priorFailureTarget?.watchId ?? null,
      reason: 'Remote webhook targets do not support push-session routing',
    };
  }

  // Recovery / Successful confirmation path: only route when a prior push-routed
  // failure exists and that pushing session is still live, idle, and eligible.
  if (buildState === 'Recovered' || buildState === 'Successful') {
    const target = priorFailureTarget ?? null;
    if (!target || (!target.sessionId && !target.agentSessionId)) {
      return {
        eligible: false,
        watchId: watch?.id ?? null,
        reason: 'No prior push-routed failure session found for recovery confirmation',
      };
    }

    const watchId = target.watchId ?? watch?.id ?? null;
    const live = findLiveStructured(deps.sessions, target.sessionId, target.agentSessionId);
    if (!live) {
      return {
        eligible: false,
        watchId,
        reason: 'Pushing session is no longer live for recovery confirmation',
      };
    }

    const agentProblem = checkTargetAgentForWebhook(deps.agents, live.spec.agent);
    if (agentProblem !== null) {
      return { eligible: false, watchId, reason: agentProblem };
    }

    const cwdCheck = await validateCwdAndBranch(
      deps.workspaces,
      resolveBranch,
      live.spec.cwd,
      expectedBranch ?? target.branch ?? watch?.branch ?? null,
    );
    if (!cwdCheck.ok) {
      return { eligible: false, watchId, reason: cwdCheck.reason };
    }

    const agentSessionId = live.agentSessionId ?? target.agentSessionId ?? null;
    const pushedAt = target.pushedAt ?? watch?.pushedAt ?? null;
    const lastHumanPromptAt = deps.sessions.getLastHumanPromptAt(live.id, agentSessionId);
    if (pushedAt !== null && lastHumanPromptAt !== null && lastHumanPromptAt > pushedAt) {
      return {
        eligible: false,
        watchId,
        reason: 'Pushing session moved on to newer user prompt',
      };
    }

    if (live.busy) {
      return {
        eligible: false,
        watchId,
        reason: 'Pushing session is busy mid-turn; skipping recovery routing',
      };
    }

    const sessionSkipPermissions = deps.sessions.find(live.id)?.skipPermissionsEnabled ?? false;
    if (webhookSkipPermissions && !sessionSkipPermissions) {
      return {
        eligible: false,
        watchId,
        reason:
          'Pushing session requires interactive approvals; falling back to unattended webhook session',
      };
    }

    return {
      eligible: true,
      watchId,
      pushedAt,
      targetKind: 'live',
      sessionId: live.id,
      agentSessionId,
      agent: live.spec.agent,
      cwd: cwdCheck.cwd,
      treeRoot: cwdCheck.treeRoot,
      skipPermissionsEnabled: sessionSkipPermissions,
      busy: false,
    };
  }

  // ---- Guardrail 1: Watch match, kind, and age ----
  if (!watch) {
    return {
      eligible: false,
      watchId: null,
      reason: `No matching agent push found for ${buildLabel}`,
    };
  }

  if (watch.chatKind !== 'session') {
    return {
      eligible: false,
      watchId: watch.id,
      reason: 'Pushing chat is a Pocket Agent chat, not a coding session',
    };
  }

  const maxAgeMs = config.maxPushAgeMinutes * 60_000;
  if (now - watch.pushedAt > maxAgeMs) {
    return {
      eligible: false,
      watchId: watch.id,
      reason: `Push attribution is older than ${config.maxPushAgeMinutes} minutes`,
    };
  }

  // ---- Guardrail 2: Structured coding session exists or is resumable ----
  const resuming =
    (watch.sessionId ? deps.resumingSessionFor(watch.sessionId) : null) ??
    (watch.conversationId ? deps.resumingSessionFor(watch.conversationId) : null);

  let targetKind: 'live' | 'resuming' | 'resumable';
  let sessionId: string;
  let agentSessionId: string | null;
  let agent: string;
  let rawCwd: string;
  let skipPermissionsEnabled: boolean;
  let busy: boolean;

  if (resuming !== null) {
    const persisted = deps.sessions.find(resuming.sessionId);
    if (persisted && persisted.transport !== 'structured') {
      return {
        eligible: false,
        watchId: watch.id,
        reason: 'Pushing session uses terminal transport; webhooks require structured sessions',
      };
    }
    targetKind = 'resuming';
    sessionId = resuming.sessionId;
    agentSessionId = persisted?.agentSessionId ?? watch.conversationId ?? null;
    agent = persisted?.agent ?? 'claude';
    rawCwd = resuming.cwd;
    skipPermissionsEnabled = persisted?.skipPermissionsEnabled ?? false;
    busy = true;
  } else {
    // Reject explicit terminal live sessions clearly before checking conversation holders.
    if (watch.sessionId) {
      const direct = deps.sessions.get(watch.sessionId);
      if (direct && direct.isAlive() && direct.transport !== 'structured') {
        return {
          eligible: false,
          watchId: watch.id,
          reason: 'Pushing session uses terminal transport; webhooks require structured sessions',
        };
      }
    }

    const live = findLiveStructured(deps.sessions, watch.sessionId, watch.conversationId);
    if (live !== null) {
      targetKind = 'live';
      sessionId = live.id;
      agentSessionId = live.agentSessionId ?? watch.conversationId ?? null;
      agent = live.spec.agent;
      rawCwd = live.spec.cwd;
      skipPermissionsEnabled = deps.sessions.find(live.id)?.skipPermissionsEnabled ?? false;
      busy = live.busy;
    } else {
      const persisted = watch.sessionId ? deps.sessions.find(watch.sessionId) : null;
      if (!persisted) {
        return {
          eligible: false,
          watchId: watch.id,
          reason:
            'Pushing coding session record was not found; falling back to normal webhook session',
        };
      }
      if (persisted.transport !== 'structured') {
        return {
          eligible: false,
          watchId: watch.id,
          reason: 'Pushing session uses terminal transport; webhooks require structured sessions',
        };
      }
      const resumeId = persisted.agentSessionId ?? watch.conversationId ?? null;
      if (!resumeId) {
        return {
          eligible: false,
          watchId: watch.id,
          reason: 'Pushing coding session cannot be resumed (no saved conversation ID)',
        };
      }
      targetKind = 'resumable';
      sessionId = persisted.id;
      agentSessionId = resumeId;
      agent = persisted.agent;
      rawCwd = persisted.cwd;
      skipPermissionsEnabled = persisted.skipPermissionsEnabled;
      busy = false;
    }
  }

  // Enforce structured-transport, availability, and unattended-provider gate
  // (`allow_unattended` / `requiresAttendedUse`) across live, resuming, and
  // resumable branches alike.
  const agentProblem = checkTargetAgentForWebhook(deps.agents, agent);
  if (agentProblem !== null) {
    return { eligible: false, watchId: watch.id, reason: agentProblem };
  }

  // ---- Guardrail 3: Working tree containment, existence & branch match ----
  const cwdCheck = await validateCwdAndBranch(
    deps.workspaces,
    resolveBranch,
    rawCwd,
    expectedBranch ?? watch.branch ?? null,
  );
  if (!cwdCheck.ok) {
    return { eligible: false, watchId: watch.id, reason: cwdCheck.reason };
  }

  // ---- Guardrail 4: Session has not moved on to unrelated human work ----
  const lastHumanPromptAt = deps.sessions.getLastHumanPromptAt(sessionId, agentSessionId);
  if (lastHumanPromptAt !== null && lastHumanPromptAt > watch.pushedAt) {
    return {
      eligible: false,
      watchId: watch.id,
      reason: 'Pushing session moved on to newer user prompt',
    };
  }

  // ---- Guardrail 5: Busy policy (whenBusy) ----
  if ((busy || targetKind === 'resuming') && config.whenBusy === 'fallback') {
    return {
      eligible: false,
      watchId: watch.id,
      reason: 'Pushing session is busy mid-turn (whenBusy=fallback)',
    };
  }

  // ---- Guardrail 6: Permission posture invariant (never silently elevate) ----
  if (webhookSkipPermissions && !skipPermissionsEnabled) {
    return {
      eligible: false,
      watchId: watch.id,
      reason:
        'Pushing session requires interactive approvals; falling back to unattended webhook session',
    };
  }

  // ---- Guardrail 7: Auto-fix loop cap (per session/conversation + global 30m chain cap) ----
  const lastRecoveredAt = readLastPushRoutedRecoveryAt(deps.db, {
    webhookId,
    sessionId,
    agentSessionId,
    issueKey: subjectKey,
    excludeDeliveryId: deliveryId,
  });
  const sessionWindowStart = Math.max(
    lastHumanPromptAt ?? 0,
    lastRecoveredAt ?? 0,
    now - SESSION_RETRY_WINDOW_MS,
  );
  const recentAttempts = countRecentPushRoutedFailures(deps.db, {
    webhookId,
    sessionId,
    agentSessionId,
    sinceMs: sessionWindowStart,
    excludeDeliveryId: deliveryId,
  });
  if (recentAttempts >= config.maxAutoFixAttempts) {
    return {
      eligible: false,
      watchId: watch.id,
      reason: `Auto-fix attempt limit reached (${recentAttempts}/${config.maxAutoFixAttempts})`,
    };
  }

  const chainCap = config.maxAutoFixAttempts + 1;
  const chainWindowStart = Math.max(lastRecoveredAt ?? 0, now - CHAIN_RETRY_WINDOW_MS);
  const chainAttempts = countRecentChainPushRoutedFailures(deps.db, {
    webhookId,
    issueKey: subjectKey,
    sinceMs: chainWindowStart,
    excludeDeliveryId: deliveryId,
  });
  if (chainAttempts >= chainCap) {
    return {
      eligible: false,
      watchId: watch.id,
      reason: `Branch auto-fix chain ceiling reached (${chainAttempts}/${chainCap} in 30m)`,
    };
  }

  return {
    eligible: true,
    watchId: watch.id,
    pushedAt: watch.pushedAt,
    targetKind,
    sessionId,
    agentSessionId,
    agent,
    cwd: cwdCheck.cwd,
    treeRoot: cwdCheck.treeRoot,
    skipPermissionsEnabled,
    busy,
  };
}

function checkTargetAgentForWebhook(agents: AgentRegistry, agentId: string): string | null {
  const problem = structuredAgentProblem(agents, agentId, 'triggered by a webhook');
  if (problem !== null) return problem;
  const adapter = agents.get(agentId);
  if (!adapter || adapter.isAvailable?.() === false) {
    return `Pushing session agent "${agentId}" is unavailable`;
  }
  return null;
}

function findLiveStructured(
  sessions: SessionManager,
  sessionId: string | null,
  conversationId: string | null,
): StructuredLikeSession | null {
  if (sessionId) {
    const direct = sessions.get(sessionId);
    if (direct && direct.isAlive() && direct.transport === 'structured') {
      return direct;
    }
  }
  if (conversationId) {
    const holder = sessions.findLiveConversationHolder(conversationId);
    if (holder && holder.isAlive()) {
      return holder;
    }
  }
  return null;
}

async function validateCwdAndBranch(
  workspaces: WorkspaceRegistry,
  resolveBranch: (cwd: string) => Promise<GitBranchResolution>,
  rawCwd: string,
  expectedBranch: string | null,
): Promise<{ ok: true; cwd: string; treeRoot: string } | { ok: false; reason: string }> {
  let resolvedCwd: string;
  try {
    resolvedCwd = await workspaces.resolveWorkspacePath(rawCwd);
  } catch (err) {
    if (err instanceof WorkspaceError) {
      if (err.code === 'not_found') {
        return { ok: false, reason: 'Pushing session worktree no longer exists' };
      }
      if (err.code === 'forbidden') {
        return { ok: false, reason: 'Pushing session directory is outside configured workspaces' };
      }
      return { ok: false, reason: err.message };
    }
    throw err;
  }

  const wantBranch = expectedBranch?.trim() || null;
  if (wantBranch) {
    const branchRes = await resolveBranch(resolvedCwd);
    if (!branchRes.ok) {
      return {
        ok: false,
        reason: branchRes.detached
          ? `Pushing session is on a detached HEAD (expected ${wantBranch})`
          : `Could not verify pushing session git branch (expected ${wantBranch})`,
      };
    }
    if (branchRes.branch !== wantBranch) {
      return {
        ok: false,
        reason: `Pushing session branch changed (expected ${wantBranch}, got ${branchRes.branch})`,
      };
    }
  }

  return { ok: true, cwd: resolvedCwd, treeRoot: treeRootOf(resolvedCwd) };
}
