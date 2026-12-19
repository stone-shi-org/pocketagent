import {
  isCustomClaudeProviderId,
  type GitStatus,
  type ProjectInfo,
  type SessionInfo,
} from '@pocketagent/protocol';
import { agentAccentClass, agentIconName } from '../agent/agent-icon.js';
import { Icon } from './Icon.js';
import { GIT_STATUS_LABEL, isShortGitBranch } from './ProjectList.js';

/**
 * PA-314: Git & checkout metadata rendered in the compact session header
 * subtitle (`AgentPane` and `TerminalPage`).
 */
export interface SessionGitContext {
  projectName: string | null;
  worktreeName: string | null;
  gitBranch: string | null;
  gitStatus: GitStatus | null;
  gitCommit: string | null;
}

/**
 * Preserves optional REST-fetched git fields (`GET /api/sessions/:id`) when a
 * subsequent WebSocket `attached` or `status` frame delivers a `SessionInfo`
 * without them (WS frames deliberately skip `git status` lookups).
 */
export function mergeSessionGitMeta(prev: SessionInfo | null, next: SessionInfo): SessionInfo {
  if (!prev || prev.id !== next.id || prev.cwd !== next.cwd) return next;
  const nextHasGit =
    next.gitBranch !== undefined ||
    next.gitStatus !== undefined ||
    next.gitCommit !== undefined ||
    next.worktreeName !== undefined;
  if (nextHasGit) return next;
  const prevHasGit =
    prev.gitBranch !== undefined ||
    prev.gitStatus !== undefined ||
    prev.gitCommit !== undefined ||
    prev.worktreeName !== undefined;
  if (!prevHasGit) return next;
  return {
    ...next,
    gitBranch: prev.gitBranch,
    gitStatus: prev.gitStatus,
    gitCommit: prev.gitCommit,
    worktreeName: prev.worktreeName,
  };
}

function normalizePath(p: string): string {
  const unified = p.replace(/\\/g, '/');
  return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
}

function isDescendantPath(parent: string, child: string): boolean {
  const normParent = normalizePath(parent);
  const normChild = normalizePath(child);
  if (normParent === '/') return normChild.startsWith('/');
  return normChild.startsWith(`${normParent}/`);
}

function inferProjectNameFromSession(session: SessionInfo): string | null {
  const normCwd = normalizePath(session.cwd);
  if (session.worktreeName) {
    const marker = '/.worktrees/';
    const idx = normCwd.lastIndexOf(marker);
    if (idx > 0) {
      const mainPart = normCwd.slice(0, idx);
      const base = mainPart.split('/').filter(Boolean).at(-1);
      if (base) return base;
    }
  }
  const source = normalizePath(session.workspaceLabel || session.cwd);
  const base = source.split('/').filter(Boolean).at(-1);
  return base ?? null;
}

function contextFromProjectEntry(
  ownerProject: ProjectInfo,
  entry: ProjectInfo,
  isWorktree: boolean,
): SessionGitContext | null {
  if (!entry.isGitRepo && entry.gitBranch == null && entry.gitStatus == null && entry.gitCommit == null) {
    return null;
  }
  return {
    projectName: ownerProject.name,
    worktreeName: isWorktree ? entry.name : null,
    gitBranch: entry.gitBranch ?? null,
    gitStatus: entry.gitStatus ?? null,
    gitCommit: entry.gitCommit ?? null,
  };
}

/**
 * Resolves git checkout context for a session header.
 *
 * On desktop, reuses the `projects` slice already polled by `useHostFleet`
 * (zero extra network requests) — matching either a top-level project or a
 * folded linked worktree by exact `cwd`, then deepest ancestor directory.
 * On mobile / standalone (or when `cwd` is absent from `projects`, e.g. an
 * adopted pane outside workspace roots or before the first fleet poll lands),
 * falls back to the optional git fields populated on `GET /api/sessions/:id`.
 */
export function resolveSessionGitContext(
  session: SessionInfo | null,
  projects?: readonly ProjectInfo[] | null,
): SessionGitContext | null {
  if (!session) return null;

  if (projects && projects.length > 0) {
    const targetCwd = normalizePath(session.cwd);

    // 1. Exact cwd match (check folded worktrees first, then top-level projects).
    for (const project of projects) {
      for (const worktree of project.worktrees) {
        if (normalizePath(worktree.cwd) === targetCwd) {
          return contextFromProjectEntry(project, worktree, true);
        }
      }
      if (normalizePath(project.cwd) === targetCwd) {
        return contextFromProjectEntry(project, project, false);
      }
    }

    // 2. Deepest ancestor directory match (e.g. session opened in `<repo>/apps/server`
    //    or `<repo>/.worktrees/<wt>/apps/server`).
    let bestMatch: {
      ownerProject: ProjectInfo;
      entry: ProjectInfo;
      isWorktree: boolean;
      length: number;
    } | null = null;
    for (const project of projects) {
      for (const worktree of project.worktrees) {
        const wtNorm = normalizePath(worktree.cwd);
        if (isDescendantPath(wtNorm, targetCwd) && (!bestMatch || wtNorm.length > bestMatch.length)) {
          bestMatch = { ownerProject: project, entry: worktree, isWorktree: true, length: wtNorm.length };
        }
      }
      const projNorm = normalizePath(project.cwd);
      if (isDescendantPath(projNorm, targetCwd) && (!bestMatch || projNorm.length > bestMatch.length)) {
        bestMatch = { ownerProject: project, entry: project, isWorktree: false, length: projNorm.length };
      }
    }
    if (bestMatch) {
      return contextFromProjectEntry(bestMatch.ownerProject, bestMatch.entry, bestMatch.isWorktree);
    }
  }

  // Fallback to `GET /api/sessions/:id` optional git fields (mobile / standalone
  // or sessions outside the desktop `projects` tree).
  if (
    session.gitBranch != null ||
    session.gitStatus != null ||
    session.gitCommit != null
  ) {
    return {
      projectName: inferProjectNameFromSession(session),
      worktreeName: session.worktreeName ?? null,
      gitBranch: session.gitBranch ?? null,
      gitStatus: session.gitStatus ?? null,
      gitCommit: session.gitCommit ?? null,
    };
  }

  return null;
}

/**
 * Tooltip for the header git badge:
 * `projectName / worktreeName · branch · shortCommit · status · workspaceLabel`
 * with full `workspaceLabel` always inspectable.
 */
export function formatSessionGitTooltip(session: SessionInfo, git: SessionGitContext): string {
  const branchText = git.gitBranch ?? 'HEAD';
  const projectPart = git.projectName
    ? git.worktreeName
      ? `${git.projectName} / ${git.worktreeName}`
      : git.projectName
    : git.worktreeName;
  const shortCommit = git.gitCommit ? git.gitCommit.slice(0, 7) : null;
  const statusLabel = git.gitStatus ? GIT_STATUS_LABEL[git.gitStatus] : null;
  const workspacePart =
    session.workspaceLabel && session.workspaceLabel !== projectPart
      ? session.workspaceLabel
      : null;

  return [projectPart, branchText, shortCommit, statusLabel, workspacePart]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
}

interface SessionHeaderSubtitleProps {
  session: SessionInfo | null;
  git: SessionGitContext | null;
  /** Structured sessions pass the active model label; terminals omit it. */
  modelLabel?: string | null;
  /** Embedded Vault chat omits the git badge to preserve horizontal space. */
  embedded?: boolean;
}

/**
 * Compact session header subtitle shared by `AgentPane` and `TerminalPage` (PA-314):
 * tinted agent mascot icon (+ provider tag when icon is shared), optional git
 * branch/worktree pill with inline status dot matching `ProjectList`, and
 * optional model pill matching `AgentCard`.
 */
export function SessionHeaderSubtitle({
  session,
  git,
  modelLabel = null,
  embedded = false,
}: SessionHeaderSubtitleProps): JSX.Element {
  if (!session) {
    return (
      <div className="topbar-subtitle">
        <span className="topbar-subtitle-loading">Loading…</span>
      </div>
    );
  }

  const iconName = agentIconName(session.agent);
  const accentClass = agentAccentClass(session.agent);
  // Match AgentCard: custom Claude providers share the Claude mascot and unknown
  // agents share the generic robot, so keep a short inline text tag beside the
  // icon to distinguish them without hovering.
  const showProviderTag =
    isCustomClaudeProviderId(session.agent) || iconName === 'agent-generic';
  const showGitBadge = !embedded && git !== null;

  const branchText = git ? (git.gitBranch ?? 'HEAD') : null;
  const showWorktree = Boolean(git?.worktreeName && git.worktreeName !== git.gitBranch);
  const shortMod =
    branchText && !showWorktree && isShortGitBranch(branchText) ? ' project-git-badge--short' : '';
  const statusMod = git?.gitStatus ? ` project-git-badge--${git.gitStatus}` : '';

  return (
    <div
      className="topbar-subtitle"
      title={!showGitBadge && session.workspaceLabel ? session.workspaceLabel : undefined}
    >
      <span
        className={`agent-mascot topbar-agent-icon${accentClass ? ` ${accentClass}` : ''}`}
        title={session.agentDisplayName}
        aria-label={session.agentDisplayName}
      >
        <Icon name={iconName} size={embedded ? 12 : 13} />
      </span>
      {showProviderTag && (
        <span className="topbar-agent-tag" title={session.agentDisplayName}>
          {session.agentDisplayName}
        </span>
      )}
      {showGitBadge && git && branchText && (
        <span
          className={`project-git-badge${shortMod}${statusMod}`}
          title={formatSessionGitTooltip(session, git)}
        >
          <Icon name="branch" size={12} className="project-git-icon" />
          <span className="project-git-branch">
            {branchText}
            {showWorktree && <span className="topbar-git-worktree"> · {git.worktreeName}</span>}
          </span>
          {git.gitStatus && (
            <span
              className={`project-git-status project-git-status--${git.gitStatus}`}
              role="img"
              aria-label={GIT_STATUS_LABEL[git.gitStatus]}
            />
          )}
        </span>
      )}
      {modelLabel && (
        <span className="agent-chip agent-chip--model" title={`Model: ${modelLabel}`}>
          <span>{modelLabel}</span>
        </span>
      )}
    </div>
  );
}
