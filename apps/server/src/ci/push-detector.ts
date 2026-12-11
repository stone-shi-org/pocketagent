import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { canonicalizePath, canonicalPathKey } from '../path-identity.js';
import { isContained } from '../workspaces/index.js';

/**
 * PA-259: Zero-subprocess agent-push detector & turn attribution.
 *
 * Reads remote-tracking reflogs under `<common gitdir>/logs/refs/remotes/<remote>/<branch>`
 * every 15 s (PA-258 §3):
 * - Tracks `{ ino, offset }` per reflog file so only newly appended bytes are
 *   read on the hot path (1 `stat`, 0 `open`/`read` when unchanged).
 * - Resets to offset 0 when `git reflog expire` / `git gc` rotates the file
 *   (inode changes or size shrinks), while preventing historical replays via
 *   `detectorStartedAt` + a bounded dedup window.
 * - Accepts ONLY exact tab-delimited `update by push` entries (`git fetch` /
 *   `git pull` write different messages and are ignored).
 * - Excludes Notes vault paths and their common gitdirs.
 * - Attributes each push ONLY if a structured coding session (using
 *   `SessionManager`'s `isMidTurn` / `busySince` + recent turn history) or a
 *   Pocket Agent turn was active in a tree of that repo within ±30 s of
 *   `pushedAt`; otherwise drops the push so human pushes are never tracked.
 */

export const PUSH_DETECTOR_INTERVAL_MS = 15_000;
export const PUSH_ATTRIBUTION_WINDOW_MS = 30_000;
const EMITTED_DEDUP_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_EMITTED_DEDUP_ENTRIES = 2_000;
const ZERO_SHA = '0000000000000000000000000000000000000000';

export interface ParsedReflogPush {
  oldSha: string;
  newSha: string;
  /** Epoch milliseconds (Git reflog timestamps have 1 s precision). */
  pushedAt: number;
}

export interface DetectedPush {
  /** Canonical `<common gitdir>` path. */
  gitdir: string;
  /** Canonical project folder path owning this repo. */
  repoPath: string;
  remote: string;
  /** Sanitized remote URL from `<common gitdir>/config` (no credentials). */
  remoteUrl: string | null;
  branch: string;
  oldSha: string;
  newSha: string;
  pushedAt: number;
}

export interface AttributionPushCommand {
  /** Epoch ms when the agent invoked `git push`. */
  at: number;
  /** Resolved working directory targeted by the push command (accounting for `cd` / `git -C`). */
  cwd: string;
  /** Explicit destination branch names parsed from push refspecs (e.g. `HEAD:master` -> `master`). */
  targetBranches?: readonly string[];
  /** True when `--all` or `--mirror` was passed to `git push`. */
  pushAll?: boolean;
}

export interface AttributionTurnCandidate {
  chatKind: 'session' | 'planner';
  sessionId: string | null;
  conversationId: string | null;
  chatId: string | null;
  chatTitle: string;
  /** Working directories (main checkout, worktree, or subdirectories) active during this turn. */
  cwds: readonly string[];
  /** Observed `git push` shell commands invoked during this turn. */
  pushCommands?: readonly AttributionPushCommand[];
  startedAt: number;
  /** `null` while the turn is still in flight; epoch ms once finished. */
  endedAt: number | null;
}

export interface PushAttribution {
  chatKind: 'session' | 'planner';
  sessionId: string | null;
  conversationId: string | null;
  chatId: string | null;
  chatTitle: string;
}

export interface AttributedPush {
  push: DetectedPush;
  attribution: PushAttribution;
}

interface ReflogFileCursor {
  ino: number;
  offset: number;
}

const REFLOG_HEAD_RE = /^([0-9a-f]{40}) ([0-9a-f]{40}) /;
const REFLOG_TAIL_RE = / (\d{9,13}) [+-]\d{4}$/;

/**
 * Parse a single remote-tracking reflog line (PA-258 §3.1):
 * `<oldSha> <newSha> <committerName> <<email>> <unixSec> <±HHMM>\tupdate by push`
 *
 * Parses metadata from both ends because `<committerName>` may contain spaces.
 * Returns `null` for non-push entries (e.g. `fetch origin: fast-forward`),
 * malformed lines, or zero-SHA branch deletions.
 */
export function parseReflogLine(rawLine: string): ParsedReflogPush | null {
  const tabIdx = rawLine.indexOf('\t');
  if (tabIdx <= 0) return null;

  const message = rawLine.slice(tabIdx + 1).replace(/\r$/, '');
  if (message !== 'update by push') return null;

  const meta = rawLine.slice(0, tabIdx);
  const head = REFLOG_HEAD_RE.exec(meta);
  if (!head?.[1] || !head[2]) return null;
  const oldSha = head[1];
  const newSha = head[2];
  if (newSha === ZERO_SHA) return null;

  const tail = REFLOG_TAIL_RE.exec(meta);
  if (!tail?.[1]) return null;
  const pushedAtSec = Number(tail[1]);
  if (!Number.isSafeInteger(pushedAtSec) || pushedAtSec <= 0) return null;

  return {
    oldSha,
    newSha,
    pushedAt: pushedAtSec * 1000,
  };
}

/**
 * Resolve the `<gitdir>` (per-worktree or main) and canonical `<common gitdir>`
 * for `startDir` by walking upward looking for `.git` — pure filesystem reads,
 * zero `git` subprocesses (PA-258 §3.1).
 */
export async function resolveGitDirsForPath(
  startDir: string,
): Promise<{ gitDir: string; commonGitDir: string; isWorktree: boolean } | null> {
  let current: string;
  try {
    await fs.stat(path.resolve(startDir));
    current = canonicalizePath(startDir);
  } catch {
    return null;
  }

  for (let depth = 0; depth < 24; depth++) {
    const dotGit = path.join(current, '.git');
    let stat;
    try {
      stat = await fs.stat(dotGit);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
      continue;
    }

    if (stat.isDirectory()) {
      try {
        await fs.stat(dotGit);
        const real = canonicalizePath(dotGit);
        return { gitDir: real, commonGitDir: real, isWorktree: false };
      } catch {
        return null;
      }
    }

    if (stat.isFile()) {
      try {
        const pointer = await fs.readFile(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/m.exec(pointer);
        if (!match?.[1]) return null;
        const gitDirRaw = path.resolve(current, match[1].trim());
        await fs.stat(gitDirRaw);
        const gitDir = canonicalizePath(gitDirRaw);

        let commonGitDir = gitDir;
        let isWorktree = false;
        try {
          const commonRaw = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
          if (commonRaw) {
            const commonCandidate = path.resolve(gitDir, commonRaw);
            await fs.stat(commonCandidate);
            commonGitDir = canonicalizePath(commonCandidate);
            isWorktree = canonicalPathKey(commonGitDir) !== canonicalPathKey(gitDir);
          }
        } catch {
          // Submodule or standalone gitdir pointer without separate commondir.
        }
        return { gitDir, commonGitDir, isWorktree };
      } catch {
        return null;
      }
    }

    return null;
  }

  return null;
}

export async function resolveCommonGitDir(dir: string): Promise<string | null> {
  const resolved = await resolveGitDirsForPath(dir);
  return resolved?.commonGitDir ?? null;
}

const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

export interface GitHeadState {
  branch: string | null;
  sha: string | null;
}

/**
 * Resolve the ref SHA for `refName` (e.g. `refs/heads/main`) inside `commonGitDir`
 * via loose ref file or `packed-refs` fallback — zero `git` subprocesses.
 */
async function readRefShaFromCommonDir(commonGitDir: string, refName: string): Promise<string | null> {
  if (!refName.startsWith('refs/') || refName.includes('..')) return null;

  try {
    const loose = (await fs.readFile(path.join(commonGitDir, refName), 'utf8')).trim();
    if (HEX_SHA_RE.test(loose)) return loose.toLowerCase();
  } catch {
    // Loose ref may be packed into `packed-refs`.
  }

  try {
    const packed = await fs.readFile(path.join(commonGitDir, 'packed-refs'), 'utf8');
    for (const rawLine of packed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx !== 40) continue;
      if (line.slice(41).trim() === refName) {
        const sha = line.slice(0, 40);
        if (HEX_SHA_RE.test(sha)) return sha.toLowerCase();
      }
    }
  } catch {
    // `packed-refs` does not exist.
  }

  return null;
}

/**
 * Read both the checked-out branch name and resolved HEAD commit SHA from
 * `<gitDir>/HEAD` without spawning `git`.
 */
export async function readHeadStateFromDir(dir: string): Promise<GitHeadState> {
  const dirs = await resolveGitDirsForPath(dir);
  if (!dirs) return { branch: null, sha: null };
  try {
    const head = (await fs.readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')).trim();
    if (HEX_SHA_RE.test(head)) {
      return { branch: null, sha: head.toLowerCase() };
    }
    const refPrefix = 'ref: ';
    if (!head.startsWith(refPrefix)) return { branch: null, sha: null };
    const refName = head.slice(refPrefix.length).trim();
    const headsPrefix = 'refs/heads/';
    const branch = refName.startsWith(headsPrefix) ? refName.slice(headsPrefix.length) : null;
    const sha = await readRefShaFromCommonDir(dirs.commonGitDir, refName);
    return { branch, sha };
  } catch {
    return { branch: null, sha: null };
  }
}

/**
 * Read the checked-out branch name from `<gitDir>/HEAD` without spawning `git`.
 */
export async function readCurrentBranchFromDir(dir: string): Promise<string | null> {
  return (await readHeadStateFromDir(dir)).branch;
}

/**
 * Read the resolved HEAD commit SHA from `<gitDir>/HEAD` without spawning `git`.
 */
export async function readHeadShaFromDir(dir: string): Promise<string | null> {
  return (await readHeadStateFromDir(dir)).sha;
}

export interface DetectedGitPushCommand {
  cwd: string;
  targetBranches: string[];
  pushAll: boolean;
}

const SHELL_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPER_COMMANDS = new Set(['env', 'command', 'time', 'nice', 'nohup']);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);
const GIT_PUSH_VALUE_FLAGS = new Set([
  '-o',
  '--push-option',
  '--receive-pack',
  '--exec',
  '--repo',
  '--force-with-lease',
  '--recurse-submodules',
  '--signed',
]);

/** Split a shell command string into top-level command segments respecting quotes and escapes. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += ch + command[i + 1]!;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (command[i + 1] === '|') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/** Tokenize a single shell command segment, stripping quotes and simple escapes. */
function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[i + 1]!;
      inToken = true;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function normalizePushRefTarget(rawRefspec: string): string | null {
  const trimmed = rawRefspec.trim().replace(/^\+/, '');
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  const dst = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
  if (!dst) return null; // branch deletion (`:branch`)
  if (dst === 'HEAD') return null;
  const stripped = dst.startsWith('refs/heads/') ? dst.slice('refs/heads/'.length) : dst;
  if (!stripped || stripped.startsWith('refs/')) return null;
  return stripped;
}

function resolveShellDir(currentCwd: string, rawDir: string): string {
  const cleaned = rawDir.trim();
  if (!cleaned || cleaned.startsWith('$') || cleaned.startsWith('~')) return currentCwd;
  return path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(currentCwd, cleaned);
}

/**
 * Inspect a shell command string for non-dry-run `git ... push` invocations.
 * Tracks `cd <dir>` across chained commands and `git -C <dir>` / `--work-tree`
 * / `--git-dir` flags so cross-worktree pushes (`git -C /main push origin master`)
 * resolve to the actual target checkout.
 */
export function detectGitPushCommands(
  command: string,
  baseCwd: string,
): DetectedGitPushCommand[] {
  if (!command || !command.includes('push') || !command.includes('git')) return [];

  const results: DetectedGitPushCommand[] = [];
  let currentCwd = baseCwd;

  for (const segment of splitShellSegments(command)) {
    const tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) continue;

    let idx = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (SHELL_ENV_ASSIGN_RE.test(tok)) {
        idx++;
        continue;
      }
      if (SHELL_WRAPPER_COMMANDS.has(tok)) {
        idx++;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;

    const exe = tokens[idx]!;
    if (exe === 'cd') {
      const target = tokens[idx + 1];
      if (target && target !== '-' && !target.startsWith('-')) {
        currentCwd = resolveShellDir(currentCwd, target);
      }
      continue;
    }

    const exeBase = path.basename(exe).toLowerCase();
    if (exeBase !== 'git' && exeBase !== 'git.exe') continue;
    idx++;

    let pushCwd = currentCwd;
    let subcommand: string | null = null;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (!tok.startsWith('-')) {
        subcommand = tok;
        idx++;
        break;
      }
      if (tok === '-C' && idx + 1 < tokens.length) {
        pushCwd = resolveShellDir(pushCwd, tokens[idx + 1]!);
        idx += 2;
        continue;
      }
      if (tok.startsWith('-C') && tok.length > 2) {
        pushCwd = resolveShellDir(pushCwd, tok.slice(2));
        idx++;
        continue;
      }
      if (tok === '--work-tree' && idx + 1 < tokens.length) {
        pushCwd = resolveShellDir(pushCwd, tokens[idx + 1]!);
        idx += 2;
        continue;
      }
      if (tok.startsWith('--work-tree=')) {
        pushCwd = resolveShellDir(pushCwd, tok.slice('--work-tree='.length));
        idx++;
        continue;
      }
      if (tok === '--git-dir' && idx + 1 < tokens.length) {
        const gd = resolveShellDir(pushCwd, tokens[idx + 1]!);
        pushCwd = path.basename(gd) === '.git' ? path.dirname(gd) : gd;
        idx += 2;
        continue;
      }
      if (tok.startsWith('--git-dir=')) {
        const gd = resolveShellDir(pushCwd, tok.slice('--git-dir='.length));
        pushCwd = path.basename(gd) === '.git' ? path.dirname(gd) : gd;
        idx++;
        continue;
      }
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok) && idx + 1 < tokens.length) {
        idx += 2;
        continue;
      }
      idx++;
    }

    if (subcommand !== 'push') continue;

    let dryRun = false;
    let pushAll = false;
    let deleteFlag = false;
    const positionals: string[] = [];
    let afterDoubleDash = false;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (!afterDoubleDash && tok === '--') {
        afterDoubleDash = true;
        idx++;
        continue;
      }
      if (!afterDoubleDash && tok.startsWith('-')) {
        if (tok === '--dry-run' || tok === '-n') dryRun = true;
        else if (tok === '--all' || tok === '--mirror') pushAll = true;
        else if (tok === '--delete' || tok === '-d') deleteFlag = true;
        else if (GIT_PUSH_VALUE_FLAGS.has(tok) && idx + 1 < tokens.length) {
          idx += 2;
          continue;
        }
        idx++;
        continue;
      }
      positionals.push(tok);
      idx++;
    }

    if (dryRun || deleteFlag) continue;

    // Positional args to `git push [<repository> [<refspec>...]]`:
    // index 0 is the remote name/URL; indices 1..N are refspecs.
    const targetBranches: string[] = [];
    let sawNonDeletionRefspec = false;
    for (let p = 1; p < positionals.length; p++) {
      const raw = positionals[p]!.trim();
      if (!raw.startsWith(':')) {
        sawNonDeletionRefspec = true;
      }
      const branch = normalizePushRefTarget(raw);
      if (branch && !targetBranches.includes(branch)) {
        targetBranches.push(branch);
      }
    }
    if (positionals.length > 1 && !sawNonDeletionRefspec) continue;

    results.push({
      cwd: pushCwd,
      targetBranches,
      pushAll,
    });
  }

  return results;
}

/**
 * Read `[remote "<remote>"] url = ...` from `<commonGitDir>/config` without
 * spawning `git`, stripping any embedded userinfo credentials.
 */
export async function readGitRemoteUrlFromCommonDir(
  commonGitDir: string,
  remote: string,
): Promise<string | null> {
  let content: string;
  try {
    content = await fs.readFile(path.join(commonGitDir, 'config'), 'utf8');
  } catch {
    return null;
  }

  let inSection = false;
  const escaped = remote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sectionRe = new RegExp(`^remote\\s+"${escaped}"$`);

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const header = line.slice(1, -1).trim();
      inSection = sectionRe.test(header);
      continue;
    }
    if (!inSection) continue;
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (kv?.[1]) {
      const rawVal = kv[1].trim();
      const unquoted =
        rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
          ? rawVal.slice(1, -1)
          : rawVal;
      if (unquoted !== '') return sanitizeRemoteUrl(unquoted);
    }
  }

  return null;
}

function sanitizeRemoteUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
  } catch {
    // SCP-style SSH URL (`git@host:owner/repo.git`) has no password component.
  }
  return rawUrl;
}

const PUSH_COMMAND_AFTER_WINDOW_MS = 180_000;

/**
 * Attribute a detected push to an active or recently-active structured session
 * or Pocket Agent turn in a tree sharing `push.gitdir` within ±30 s of `pushedAt`.
 *
 * Matching rules (PA-259 hardening):
 * - A candidate must share `push.gitdir` and overlap the ±30 s turn window.
 * - Hard gate: at least one of `sawGitPush` (observed matching `git push` tool
 *   call in the turn), `headShaMatches` (worktree HEAD SHA === `push.newSha`),
 *   or `branchMatches` (worktree HEAD branch === `push.branch`) must hold.
 *   Unrelated worktrees on different branches and commits are rejected instead
 *   of absorbing pushes from other trees or human terminals.
 * - Ranking prefers `sawGitPush` first, then `headShaMatches`, then
 *   `branchMatches`, then turn-window proximity.
 *
 * Returns `null` when no agent turn matches (e.g. a human ran `git push`).
 */
export async function attributePush(
  push: DetectedPush,
  candidates: readonly AttributionTurnCandidate[],
  now = Date.now(),
  windowMs = PUSH_ATTRIBUTION_WINDOW_MS,
): Promise<PushAttribution | null> {
  interface ScoredMatch {
    candidate: AttributionTurnCandidate;
    sawGitPush: boolean;
    headShaMatches: boolean;
    branchMatches: boolean;
    strictInside: boolean;
    distanceMs: number;
    stillActive: boolean;
  }

  const commonDirCache = new Map<string, string | null>();
  const headStateCache = new Map<string, GitHeadState>();

  const getCommonDir = async (cwd: string): Promise<string | null> => {
    if (commonDirCache.has(cwd)) return commonDirCache.get(cwd) ?? null;
    const resolved = await resolveCommonGitDir(cwd);
    commonDirCache.set(cwd, resolved);
    return resolved;
  };

  const getHeadState = async (cwd: string): Promise<GitHeadState> => {
    const cached = headStateCache.get(cwd);
    if (cached) return cached;
    const state = await readHeadStateFromDir(cwd);
    headStateCache.set(cwd, state);
    return state;
  };

  const pushShaLower = push.newSha.toLowerCase();
  const matches: ScoredMatch[] = [];
  for (const candidate of candidates) {
    const end = candidate.endedAt ?? now;
    if (push.pushedAt < candidate.startedAt - windowMs || push.pushedAt > end + windowMs) {
      continue;
    }

    const candidateCwds = new Set<string>();
    for (const cwd of candidate.cwds) {
      if (cwd) candidateCwds.add(cwd);
    }
    for (const pc of candidate.pushCommands ?? []) {
      if (pc.cwd) candidateCwds.add(pc.cwd);
    }

    const matchingCwds: string[] = [];
    for (const cwd of candidateCwds) {
      if ((await getCommonDir(cwd)) === push.gitdir) {
        matchingCwds.push(cwd);
      }
    }
    if (matchingCwds.length === 0) continue;

    let headShaMatches = false;
    let branchMatches = false;
    for (const cwd of matchingCwds) {
      const head = await getHeadState(cwd);
      if (head.sha === pushShaLower) headShaMatches = true;
      if (head.branch === push.branch) branchMatches = true;
    }

    let sawGitPush = false;
    for (const pc of candidate.pushCommands ?? []) {
      if (!pc.cwd) continue;
      if ((await getCommonDir(pc.cwd)) !== push.gitdir) continue;
      const maxAfter = Math.min(
        end + windowMs,
        pc.at + Math.max(windowMs, PUSH_COMMAND_AFTER_WINDOW_MS),
      );
      if (push.pushedAt < pc.at - windowMs || push.pushedAt > maxAfter) continue;

      const pcHead = await getHeadState(pc.cwd);
      const pcTargets = pc.targetBranches ?? [];
      if (
        pc.pushAll ||
        pcTargets.includes(push.branch) ||
        pcHead.sha === pushShaLower ||
        pcHead.branch === push.branch
      ) {
        sawGitPush = true;
        break;
      }
    }

    if (!sawGitPush && !headShaMatches && !branchMatches) {
      continue;
    }

    const strictInside = push.pushedAt >= candidate.startedAt && push.pushedAt <= end;
    const distanceMs = strictInside
      ? 0
      : push.pushedAt < candidate.startedAt
        ? candidate.startedAt - push.pushedAt
        : push.pushedAt - end;

    matches.push({
      candidate,
      sawGitPush,
      headShaMatches,
      branchMatches,
      strictInside,
      distanceMs,
      stillActive: candidate.endedAt === null,
    });
  }

  if (matches.length === 0) return null;

  matches.sort((a, b) => {
    if (a.sawGitPush !== b.sawGitPush) return a.sawGitPush ? -1 : 1;
    if (a.headShaMatches !== b.headShaMatches) return a.headShaMatches ? -1 : 1;
    if (a.branchMatches !== b.branchMatches) return a.branchMatches ? -1 : 1;
    if (a.strictInside !== b.strictInside) return a.strictInside ? -1 : 1;
    if (a.distanceMs !== b.distanceMs) return a.distanceMs - b.distanceMs;
    if (a.stillActive !== b.stillActive) return a.stillActive ? -1 : 1;
    if (a.candidate.chatKind !== b.candidate.chatKind) {
      return a.candidate.chatKind === 'session' ? -1 : 1;
    }
    return b.candidate.startedAt - a.candidate.startedAt;
  });

  const winner = matches[0]!.candidate;
  return {
    chatKind: winner.chatKind,
    sessionId: winner.sessionId,
    conversationId: winner.conversationId,
    chatId: winner.chatId,
    chatTitle: winner.chatTitle,
  };
}

async function listRemoteReflogFiles(
  remotesLogDir: string,
): Promise<{ filePath: string; remote: string; branch: string }[]> {
  const out: { filePath: string; remote: string; branch: string }[] = [];

  let remoteEntries;
  try {
    remoteEntries = await fs.readdir(remotesLogDir, { withFileTypes: true });
  } catch {
    return out;
  }

  const walk = async (dir: string, remote: string, segments: string[]): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, remote, [...segments, entry.name]);
      } else if (entry.isFile()) {
        const branch = [...segments, entry.name].join('/');
        if (!branch || branch === 'HEAD') continue;
        out.push({ filePath: fullPath, remote, branch });
      }
    }
  };

  for (const remoteEntry of remoteEntries) {
    if (!remoteEntry.isDirectory()) continue;
    await walk(path.join(remotesLogDir, remoteEntry.name), remoteEntry.name, []);
  }

  return out;
}

export interface PushDetectorOptions {
  /** Returns currently added project folder roots (`workspaces.getRoots()`). */
  getWorkspaceRoots: () => readonly string[];
  /** Returns canonical paths of Notes vaults to exclude. */
  getExcludedVaultPaths: () => readonly string[];
  /** Returns active + recent structured session and Pocket Agent turn windows. */
  getAttributionCandidates: (now: number) => readonly AttributionTurnCandidate[];
  /** Called for every push attributed to a PocketAgent turn. */
  onAttributedPush: (event: AttributedPush) => void | Promise<void>;
  /** Poll interval in ms (defaults to 15 s). */
  intervalMs?: number;
  /** Attribution grace window in ms (defaults to ±30 s). */
  attributionWindowMs?: number;
  now?: () => number;
  logger: FastifyBaseLogger;
}

export class PushDetector {
  private readonly cursors = new Map<string, ReflogFileCursor>();
  private readonly seededGitDirs = new Set<string>();
  private readonly emittedKeys = new Map<string, number>();
  private readonly detectorStartedAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;
  private stopped = false;

  constructor(private readonly opts: PushDetectorOptions) {
    this.detectorStartedAt = this.now();
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /**
   * Seed existing reflog offsets without replaying history, then begin polling
   * every 15 s.
   */
  async start(): Promise<void> {
    this.stopped = false;
    await this.scanOnce({ seedOnly: true });
    if (this.stopped) return;
    const intervalMs = this.opts.intervalMs ?? PUSH_DETECTOR_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.scanOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Execute one full scan across all non-vault project folders.
   * Exposed directly for deterministic unit tests.
   */
  async scanOnce(opts: { seedOnly?: boolean } = {}): Promise<AttributedPush[]> {
    if (this.scanning || this.stopped) return [];
    this.scanning = true;
    const emitted: AttributedPush[] = [];

    try {
      const now = this.now();
      this.pruneEmittedDedup(now);

      const vaultPaths = await this.canonicalVaultPaths();
      const vaultGitDirs = new Set<string>();
      for (const vp of vaultPaths) {
        const vg = await resolveCommonGitDir(vp);
        if (vg) vaultGitDirs.add(canonicalPathKey(vg));
      }

      // Deduplicate added project folders by `<common gitdir>`, preferring a
      // main checkout (`.git` directory) over a linked worktree when both exist.
      const reposByGitDir = new Map<string, { commonGitDir: string; repoPath: string; isWorktree: boolean }>();
      for (const rawRoot of this.opts.getWorkspaceRoots()) {
        let realRoot: string;
        try {
          await fs.stat(path.resolve(rawRoot));
          realRoot = canonicalizePath(rawRoot);
        } catch {
          continue;
        }
        if (vaultPaths.some((vp) => isContained(vp, realRoot) || isContained(realRoot, vp))) {
          continue;
        }
        const resolved = await resolveGitDirsForPath(realRoot);
        if (!resolved) continue;
        const gitDirKey = canonicalPathKey(resolved.commonGitDir);
        if (vaultGitDirs.has(gitDirKey)) continue;

        const prev = reposByGitDir.get(gitDirKey);
        if (!prev || (prev.isWorktree && !resolved.isWorktree)) {
          reposByGitDir.set(gitDirKey, {
            commonGitDir: resolved.commonGitDir,
            repoPath: realRoot,
            isWorktree: resolved.isWorktree,
          });
        }
      }

      const activeFiles = new Set<string>();
      const rawPushes: DetectedPush[] = [];
      const remoteUrlCache = new Map<string, string | null>();

      for (const [commonGitDirKey, repo] of reposByGitDir) {
        const commonGitDir = repo.commonGitDir;
        const remotesDir = path.join(commonGitDir, 'logs', 'refs', 'remotes');
        const files = await listRemoteReflogFiles(remotesDir);
        const isFirstSeenRepo = !this.seededGitDirs.has(commonGitDirKey);

        for (const file of files) {
          const fileKey = canonicalPathKey(file.filePath);
          activeFiles.add(fileKey);
          let stat;
          try {
            stat = await fs.stat(file.filePath);
          } catch {
            continue;
          }

          const prev = this.cursors.get(fileKey);

          // On initial boot or first time a repo folder is seen, record current
          // EOF so pre-existing reflog history is never replayed.
          if (opts.seedOnly || (isFirstSeenRepo && prev === undefined)) {
            this.cursors.set(fileKey, { ino: stat.ino, offset: stat.size });
            continue;
          }

          let readOffset: number;
          let rotated = false;
          if (prev === undefined) {
            // Brand-new branch reflog created in an already-seeded repo.
            readOffset = 0;
          } else if (stat.ino !== prev.ino || stat.size < prev.offset) {
            // PA-258 §3.3: `git reflog expire` / `git gc` replaced the inode or shrank the file.
            readOffset = 0;
            rotated = true;
          } else if (stat.size === prev.offset) {
            // Hot path: unchanged file — 1 stat, 0 reads.
            continue;
          } else {
            readOffset = prev.offset;
          }

          const bytesToRead = stat.size - readOffset;
          if (bytesToRead <= 0) {
            this.cursors.set(fileKey, { ino: stat.ino, offset: stat.size });
            continue;
          }

          const chunk = await readRange(file.filePath, readOffset, bytesToRead);
          if (chunk === null) continue;

          // Only advance past the last complete newline so an in-progress append
          // is never split mid-line.
          const lastNewline = chunk.lastIndexOf(0x0a);
          if (lastNewline === -1) {
            this.cursors.set(fileKey, { ino: stat.ino, offset: readOffset });
            continue;
          }
          const nextOffset = readOffset + lastNewline + 1;
          this.cursors.set(fileKey, { ino: stat.ino, offset: nextOffset });

          const text = chunk.subarray(0, lastNewline).toString('utf8');
          for (const line of text.split('\n')) {
            if (!line) continue;
            const parsed = parseReflogLine(line);
            if (!parsed) continue;

            // After a rotation or on a newly created file, never replay entries
            // predating detector startup.
            const windowMs = this.opts.attributionWindowMs ?? PUSH_ATTRIBUTION_WINDOW_MS;
            if ((rotated || prev === undefined) && parsed.pushedAt < this.detectorStartedAt - windowMs) {
              continue;
            }

            const dedupKey = `${commonGitDirKey}\0${file.remote}\0${file.branch}\0${parsed.oldSha}\0${parsed.newSha}\0${parsed.pushedAt}`;
            if (this.emittedKeys.has(dedupKey)) continue;
            this.emittedKeys.set(dedupKey, now);

            const remoteCacheKey = `${commonGitDirKey}\0${file.remote}`;
            let remoteUrl: string | null;
            if (remoteUrlCache.has(remoteCacheKey)) {
              remoteUrl = remoteUrlCache.get(remoteCacheKey) ?? null;
            } else {
              remoteUrl = await readGitRemoteUrlFromCommonDir(commonGitDir, file.remote);
              remoteUrlCache.set(remoteCacheKey, remoteUrl);
            }

            rawPushes.push({
              gitdir: commonGitDir,
              repoPath: repo.repoPath,
              remote: file.remote,
              remoteUrl,
              branch: file.branch,
              oldSha: parsed.oldSha,
              newSha: parsed.newSha,
              pushedAt: parsed.pushedAt,
            });
          }
        }

        this.seededGitDirs.add(commonGitDirKey);
      }

      // Drop cursors for deleted remote branches / removed workspace folders.
      for (const trackedPath of this.cursors.keys()) {
        if (!activeFiles.has(trackedPath)) {
          this.cursors.delete(trackedPath);
        }
      }

      if (rawPushes.length > 0) {
        const candidates = this.opts.getAttributionCandidates(now);
        const windowMs = this.opts.attributionWindowMs ?? PUSH_ATTRIBUTION_WINDOW_MS;
        for (const push of rawPushes) {
          const attribution = await attributePush(push, candidates, now, windowMs);
          if (!attribution) continue;
          const event: AttributedPush = { push, attribution };
          emitted.push(event);
          try {
            await this.opts.onAttributedPush(event);
          } catch (err) {
            this.opts.logger.warn(
              { err, branch: push.branch, sha: push.newSha.slice(0, 8) },
              'failed handling attributed agent push',
            );
          }
        }
      }
    } catch (err) {
      this.opts.logger.warn({ err }, 'push detector scan failed');
    } finally {
      this.scanning = false;
    }

    return emitted;
  }

  private async canonicalVaultPaths(): Promise<string[]> {
    const out: string[] = [];
    for (const raw of this.opts.getExcludedVaultPaths()) {
      try {
        await fs.stat(path.resolve(raw));
        out.push(canonicalizePath(raw));
      } catch {
        // Vault directory may not exist on disk yet.
      }
    }
    return out;
  }

  private pruneEmittedDedup(now: number): void {
    const cutoff = now - EMITTED_DEDUP_RETENTION_MS;
    for (const [key, seenAt] of this.emittedKeys) {
      if (seenAt < cutoff) this.emittedKeys.delete(key);
    }
    if (this.emittedKeys.size > MAX_EMITTED_DEDUP_ENTRIES) {
      const overflow = this.emittedKeys.size - MAX_EMITTED_DEDUP_ENTRIES;
      let i = 0;
      for (const key of this.emittedKeys.keys()) {
        this.emittedKeys.delete(key);
        if (++i >= overflow) break;
      }
    }
  }
}

async function readRange(filePath: string, offset: number, length: number): Promise<Buffer | null> {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, offset + totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
