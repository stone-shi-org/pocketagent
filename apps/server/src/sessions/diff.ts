import {
  clampSessionDiffMaxChars,
  type SessionDiffFile,
  type SessionDiffFileStatus,
  type SessionDiffResponse,
} from '@pocketagent/protocol';
import { execSafeGit } from '../git/safe-git.js';
import { truncate } from '../planner/tools.js';
import type { SessionManager } from './manager.js';
import type { WorkspaceRegistry } from '../workspaces/index.js';

const GIT_DIFF_TIMEOUT_MS = 20_000;
const GIT_DIFF_MAX_BUFFER = 16 * 1024 * 1024;

export type SessionDiffErrorCode = 'not_found' | 'git_failed';

export class SessionDiffError extends Error {
  readonly code: SessionDiffErrorCode;
  readonly statusCode: number;

  constructor(code: SessionDiffErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'SessionDiffError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface SessionDiffDeps {
  sessions: Pick<SessionManager, 'find'>;
  workspaces: Pick<WorkspaceRegistry, 'resolveWorkspacePath'>;
}

export interface ReadSessionGitDiffOptions {
  maxChars?: number;
}

/**
 * Unquotes a git C-style quoted path (when `core.quotePath` wraps paths with
 * spaces, quotes, or non-ASCII bytes). Returns the input untouched if unquoted.
 */
function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= '0' && next <= '7') {
        let oct = next;
        let consumed = 1;
        while (consumed < 3 && i + 1 + consumed < inner.length) {
          const d = inner[i + 1 + consumed]!;
          if (d < '0' || d > '7') break;
          oct += d;
          consumed += 1;
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += consumed;
        continue;
      }
      const escapes: Record<string, number> = {
        a: 0x07,
        b: 0x08,
        t: 0x09,
        n: 0x0a,
        v: 0x0b,
        f: 0x0c,
        r: 0x0d,
        '"': 0x22,
        '\\': 0x5c,
      };
      const mapped = escapes[next];
      if (mapped !== undefined) {
        bytes.push(mapped);
        i += 1;
        continue;
      }
    }
    const encoded = Buffer.from(ch, 'utf8');
    for (const byte of encoded) bytes.push(byte);
  }
  return Buffer.from(bytes).toString('utf8');
}

function classifyPorcelainStatus(x: string, y: string): SessionDiffFileStatus {
  if (x === '?' && y === '?') return 'untracked';
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    return 'unmerged';
  }
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'C' || y === 'C') return 'copied';
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'T' || y === 'T') return 'typechanged';
  if (x === 'M' || y === 'M') return 'modified';
  return 'unknown';
}

interface DiffFileStats {
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * Extracts per-file line addition/deletion counts and binary markers from a
 * unified `git diff` output prior to truncation.
 */
function summarizeUnifiedDiffStats(rawDiff: string): Map<string, DiffFileStats> {
  const statsByPath = new Map<string, DiffFileStats>();
  if (!rawDiff) return statsByPath;

  const lines = rawDiff.split('\n');
  let currentPath: string | null = null;
  let currentStats: DiffFileStats | null = null;
  let inHunk = false;

  const flush = (): void => {
    if (currentPath && currentStats) {
      statsByPath.set(currentPath, currentStats);
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flush();
      inHunk = false;
      currentStats = { additions: 0, deletions: 0, binary: false };
      currentPath = parseDiffGitHeaderNewPath(line);
      continue;
    }
    if (!currentStats) continue;

    if (!inHunk) {
      if (line.startsWith('rename to ')) {
        currentPath = unquoteGitPath(line.slice('rename to '.length));
        continue;
      }
      if (line.startsWith('copy to ')) {
        currentPath = unquoteGitPath(line.slice('copy to '.length));
        continue;
      }
      if (line.startsWith('+++ ')) {
        const target = line.slice(4).trim();
        if (target !== '/dev/null') {
          const unquoted = unquoteGitPath(target);
          currentPath = unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted;
        }
        continue;
      }
      if (line.startsWith('--- ')) {
        const source = line.slice(4).trim();
        if (!currentPath && source !== '/dev/null') {
          const unquoted = unquoteGitPath(source);
          currentPath = unquoted.startsWith('a/') ? unquoted.slice(2) : unquoted;
        }
        continue;
      }
      if (
        (line.startsWith('Binary files ') && line.endsWith(' differ')) ||
        line === 'GIT binary patch'
      ) {
        currentStats.binary = true;
        continue;
      }
      if (line.startsWith('@@ ')) {
        inHunk = true;
        continue;
      }
      continue;
    }

    if (line.startsWith('@@ ')) {
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      currentStats.additions += 1;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      currentStats.deletions += 1;
    }
  }
  flush();
  return statsByPath;
}

function parseDiffGitHeaderNewPath(line: string): string | null {
  const rest = line.slice('diff --git '.length).trim();
  if (!rest) return null;
  // Quoted header: `"a/foo bar" "b/foo bar"`
  if (rest.startsWith('"')) {
    const tokens: string[] = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === ' ') i += 1;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        let j = i + 1;
        while (j < rest.length) {
          if (rest[j] === '\\' && j + 1 < rest.length) {
            j += 2;
            continue;
          }
          if (rest[j] === '"') {
            j += 1;
            break;
          }
          j += 1;
        }
        tokens.push(unquoteGitPath(rest.slice(i, j)));
        i = j;
      } else {
        const space = rest.indexOf(' ', i);
        const end = space === -1 ? rest.length : space;
        tokens.push(rest.slice(i, end));
        i = end;
      }
    }
    const second = tokens[1];
    if (second) return second.startsWith('b/') ? second.slice(2) : second;
  }
  const marker = ' b/';
  const idx = rest.lastIndexOf(marker);
  if (idx !== -1) {
    return rest.slice(idx + marker.length);
  }
  return null;
}

/**
 * Splits a porcelain v1 rename/copy path (`old -> new`) respecting git quoting.
 */
function splitPorcelainRename(raw: string): { oldPath: string; newPath: string } | null {
  let inQuotes = false;
  for (let i = 0; i < raw.length - 3; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\' && inQuotes) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && raw.slice(i, i + 4) === ' -> ') {
      return {
        oldPath: unquoteGitPath(raw.slice(0, i)),
        newPath: unquoteGitPath(raw.slice(i + 4)),
      };
    }
  }
  return null;
}

/**
 * Parses `git status --porcelain=v1 --branch` output into structured
 * `SessionDiffFile` entries enriched with per-file diff counts.
 */
export function parsePorcelainStatusFiles(
  statusOutput: string,
  rawDiff = '',
): SessionDiffFile[] {
  const diffStats = summarizeUnifiedDiffStats(rawDiff);
  const files: SessionDiffFile[] = [];
  const seenPaths = new Set<string>();

  for (const rawLine of statusOutput.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line || line.startsWith('## ')) continue;
    if (line.length < 4) continue;

    const x = line[0]!;
    const y = line[1]!;
    const code = `${x}${y}`;
    const rest = line.slice(3);
    const status = classifyPorcelainStatus(x, y);

    let filePath: string;
    let oldPath: string | null = null;
    if (status === 'renamed' || status === 'copied') {
      const split = splitPorcelainRename(rest);
      if (split) {
        oldPath = split.oldPath;
        filePath = split.newPath;
      } else {
        filePath = unquoteGitPath(rest);
      }
    } else {
      filePath = unquoteGitPath(rest);
    }

    if (!filePath) continue;
    seenPaths.add(filePath);

    const stats = diffStats.get(filePath);
    files.push({
      path: filePath,
      ...(oldPath !== null ? { oldPath } : {}),
      code,
      status,
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ',
      ...(stats
        ? {
            additions: stats.binary ? null : stats.additions,
            deletions: stats.binary ? null : stats.deletions,
            binary: stats.binary,
          }
        : {}),
    });
  }

  return files;
}

/**
 * Shared workspace-contained git status & diff reader used by both
 * `GET /api/sessions/:id/diff` (PA-362) and the MCP `get_session_diff` tool.
 *
 * Always re-validates `info.cwd` through `workspaces.resolveWorkspacePath` so a
 * directory removed from the workspace list after the session started is
 * rejected rather than trusted from the persisted session row.
 */
export async function readSessionGitDiff(
  deps: SessionDiffDeps,
  sessionId: string,
  opts: ReadSessionGitDiffOptions = {},
): Promise<SessionDiffResponse> {
  const info = deps.sessions.find(sessionId);
  if (!info) {
    throw new SessionDiffError('not_found', 404, `No session ${sessionId}.`);
  }

  // Re-validated, never trusted from the row: a folder can leave the
  // workspace list long after the session ran in it.
  const cwd = await deps.workspaces.resolveWorkspacePath(info.cwd);

  const runGit = async (gitArgs: readonly string[]): Promise<string> => {
    try {
      const { stdout } = await execSafeGit(['-C', cwd, ...gitArgs], {
        timeout: GIT_DIFF_TIMEOUT_MS,
        maxBuffer: GIT_DIFF_MAX_BUFFER,
      });
      return stdout;
    } catch (err) {
      const firstLine = (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? 'unknown error';
      throw new SessionDiffError('git_failed', 422, `git ${gitArgs[0]} failed: ${firstLine}`);
    }
  };

  const status = await runGit(['status', '--porcelain=v1', '--branch']);
  const isUnbornHead =
    status.startsWith('## No commits yet on ') || status.startsWith('## Initial commit on ');
  let rawDiff: string;
  if (isUnbornHead) {
    rawDiff = await runGit(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv']);
  } else {
    rawDiff = await runGit(['diff', 'HEAD', '--no-color', '--no-ext-diff', '--no-textconv']);
  }

  const maxChars = clampSessionDiffMaxChars(opts.maxChars);
  const truncated = rawDiff.length > maxChars;
  const diff = truncated ? truncate(rawDiff, maxChars) : rawDiff;
  const files = parsePorcelainStatusFiles(status, rawDiff);

  return {
    cwd,
    status,
    files,
    diff,
    truncated,
  };
}
