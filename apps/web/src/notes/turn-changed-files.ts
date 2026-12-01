import { diffFromToolInput } from '../agent/diff.js';
import type { ToolItem, TranscriptItem } from '../agent/transcript.js';

export interface InlineToolDiff {
  toolName: string;
  before: string;
  after: string;
}

/**
 * Target handed to `NoteDiffDialog` when a user clicks **Diff** on a turn's
 * changed-files chip (either a Pocket Agent turn with a `versionId`, or a
 * coding-agent turn whose file mutations were derived from its tool calls).
 */
export interface ChangedFileDiffTarget {
  relPath: string;
  /** Present on Pocket Agent turns (links directly to `compareDocFileVersions`). */
  versionId?: string;
  /** Inline before/after snippets extracted from coding-agent tool inputs (fallback / toggle). */
  inlineDiffs?: InlineToolDiff[];
  /** True when the turn used a full-file write tool (`Write`/`write_file`/`write_to_file`). */
  hasFullWrite?: boolean;
  /** Optional summary text (e.g. `Edited via Edit` or Pocket Agent summary). */
  summary?: string;
  /**
   * PA-191: True when the edit occurred inside an opt-in vault worktree rather
   * than the main checkout. `NoteDiffDialog` renders the inline tool edit
   * directly instead of querying main-checkout version history or opening the
   * main checkout's unmerged copy.
   */
  inWorktree?: boolean;
  /** Optional worktree folder/branch label when `inWorktree` is true. */
  worktreeBranch?: string;
}

export interface DerivedTurnChangedFile {
  relPath: string;
  toolNames: string[];
  inlineDiffs: InlineToolDiff[];
  hasFullWrite: boolean;
  summary: string;
  inWorktree: boolean;
  worktreeBranch?: string;
}

export interface CodingTurnPathOptions {
  /** Live or saved cwd of the coding session (may be a worktree or symlink alias). */
  sessionCwd?: string | null;
  /** Additional known path aliases for this session (e.g. `session_started.cwd`). */
  extraRootPaths?: readonly (string | null | undefined)[];
}

export interface ResolvedVaultChangedFile {
  relPath: string;
  inWorktree: boolean;
  worktreeBranch?: string;
}

const MUTATING_FILE_TOOLS = new Set([
  // Claude Code
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  // Antigravity (agy) & Pocket Agent / Pi / OpenCode
  'write_to_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit_file',
  'sed_file',
  'write',
  'edit',
  // Codex
  'fileChange',
  'apply_patch',
]);

const FULL_WRITE_TOOLS = new Set(['Write', 'write_file', 'write_to_file', 'write']);

const IGNORED_TOP_SEGMENTS = new Set(['.git', '.obsidian', '.pocketagent', '.worktrees']);

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * On macOS `/var`, `/tmp`, and `/etc` are symlinks to `/private/var`,
 * `/private/tmp`, and `/private/etc`. Strip the `/private` alias on both sides
 * so canonical `realpath` vault roots and uncanonical tool paths still match.
 */
function stripMacPrivatePrefix(p: string): string {
  return p.replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/, '$1');
}

function normalizeRootForMatch(raw: string): string {
  return stripMacPrivatePrefix(normalizeSlashes(raw.trim()));
}

function isAbsolutePath(normPath: string): boolean {
  return normPath.startsWith('/') || /^[a-zA-Z]:\//.test(normPath);
}

function cleanRelativeVaultPath(rel: string): string | null {
  const segments: string[] = [];
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    segments.push(seg);
  }
  if (segments.length === 0) return null;
  if (IGNORED_TOP_SEGMENTS.has(segments[0]!)) return null;
  return segments.join('/');
}

/**
 * Detects whether `candidateCwd` is a linked vault worktree checkout under
 * `<vault>/.worktrees/<name>` (including when reached through a symlinked vault
 * prefix). Returns the worktree folder label or `null` for main-vault paths.
 */
export function detectWorktreeBranchFromCwd(
  candidateCwd: string | null | undefined,
  vaultRootPath: string,
): string | null {
  if (!candidateCwd) return null;
  const normCwd = normalizeRootForMatch(candidateCwd);
  const normVault = normalizeRootForMatch(vaultRootPath);
  if (!normCwd || !normVault) return null;

  const directPrefix = `${normVault}/.worktrees/`;
  if (normCwd.startsWith(directPrefix)) {
    const rest = normCwd.slice(directPrefix.length);
    const label = rest.split('/').filter(Boolean)[0];
    return label ?? null;
  }

  // Also handle a worktree reached via a symlinked vault root (e.g. Linux
  // `/home/me/notes/.worktrees/reorg` when `vault.path` is `/mnt/data/notes`),
  // provided the main vault root itself does not sit inside `.worktrees/`.
  if (!normVault.includes('/.worktrees/')) {
    const marker = '/.worktrees/';
    const idx = normCwd.lastIndexOf(marker);
    if (idx > 0) {
      const rest = normCwd.slice(idx + marker.length);
      const label = rest.split('/').filter(Boolean)[0];
      return label ?? null;
    }
  }
  return null;
}

/**
 * Resolves a tool call's `filePath` into a clean relative POSIX path together
 * with whether the file belongs to a linked vault worktree rather than the main
 * vault checkout.
 *
 * - For worktree sessions (`sessionCwd` under `<vault>/.worktrees/<name>`),
 *   absolute paths inside that worktree AND relative paths (e.g. Codex
 *   `apply_patch`) resolve with `inWorktree: true` so chips are not dropped
 *   and never open the main checkout's unmerged copy.
 * - For main-vault sessions, additional non-worktree `sessionCwd` /
 *   `extraRootPaths` (e.g. `session_started.cwd` on symlinked Linux paths) and
 *   macOS `/private` aliases all resolve cleanly to the main vault.
 * - Rejects paths escaping the matched root or targeting `.git/`, `.obsidian/`,
 *   `.pocketagent/`, or `.worktrees/`.
 */
export function resolveVaultChangedFilePath(
  rawPath: string | null | undefined,
  vaultRootPath: string,
  options?: CodingTurnPathOptions,
): ResolvedVaultChangedFile | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const normVault = normalizeRootForMatch(vaultRootPath);
  if (!normVault) return null;

  const worktreeRoots: Array<{ root: string; branch: string }> = [];
  const mainRoots: string[] = [normVault];

  const seenWorktree = new Set<string>();
  const seenMain = new Set<string>([normVault]);

  const candidates = [options?.sessionCwd, ...(options?.extraRootPaths ?? [])];
  for (const cand of candidates) {
    if (!cand || !cand.trim()) continue;
    const normCand = normalizeRootForMatch(cand);
    if (!normCand) continue;
    const wtBranch = detectWorktreeBranchFromCwd(normCand, normVault);
    if (wtBranch) {
      if (!seenWorktree.has(normCand)) {
        seenWorktree.add(normCand);
        worktreeRoots.push({ root: normCand, branch: wtBranch });
      }
    } else if (!seenMain.has(normCand)) {
      seenMain.add(normCand);
      mainRoots.push(normCand);
    }
  }

  const normPath = stripMacPrivatePrefix(trimmed.replace(/\\/g, '/'));
  const sessionInWorktree = worktreeRoots.length > 0;
  const primaryWorktreeBranch = worktreeRoots[0]?.branch;

  if (!isAbsolutePath(normPath)) {
    const cleaned = cleanRelativeVaultPath(normPath.replace(/^\.\//, ''));
    if (!cleaned) return null;
    return {
      relPath: cleaned,
      inWorktree: sessionInWorktree,
      ...(sessionInWorktree && primaryWorktreeBranch ? { worktreeBranch: primaryWorktreeBranch } : {}),
    };
  }

  // Match worktree roots BEFORE main vault roots because a worktree path lives
  // underneath `<vault>/.worktrees/<name>`.
  for (const wt of worktreeRoots) {
    const prefix = `${wt.root}/`;
    if (normPath.startsWith(prefix)) {
      const cleaned = cleanRelativeVaultPath(normPath.slice(prefix.length));
      if (!cleaned) return null;
      return { relPath: cleaned, inWorktree: true, worktreeBranch: wt.branch };
    }
  }

  for (const root of mainRoots) {
    const prefix = `${root}/`;
    if (normPath.startsWith(prefix)) {
      const cleaned = cleanRelativeVaultPath(normPath.slice(prefix.length));
      if (!cleaned) return null;
      return { relPath: cleaned, inWorktree: false };
    }
  }

  return null;
}

/**
 * Resolves a tool call's `filePath` into a clean vault-relative POSIX path, or
 * returns `null` if the path escapes the vault/worktree or points into internal
 * metadata directories (`.git/`, `.obsidian/`, `.pocketagent/`, `.worktrees/`).
 */
export function toVaultRelativePath(
  rawPath: string | null | undefined,
  vaultRootPath: string,
  options?: CodingTurnPathOptions,
): string | null {
  return resolveVaultChangedFilePath(rawPath, vaultRootPath, options)?.relPath ?? null;
}

function extractInlineDiff(tool: ToolItem): InlineToolDiff | null {
  const std = diffFromToolInput(tool.name, tool.input);
  if (std) {
    return { toolName: tool.name, before: std.before, after: std.after };
  }
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const input = tool.input;

  if (tool.name === 'write_to_file' || tool.name === 'write') {
    const after = str(input.CodeContent) ?? str(input.content) ?? str(input.file_text);
    if (after !== null) return { toolName: tool.name, before: '', after };
  }
  if (tool.name === 'replace_file_content' || tool.name === 'edit') {
    const before = str(input.TargetContent) ?? str(input.old_string) ?? str(input.oldText);
    const after = str(input.ReplacementContent) ?? str(input.new_string) ?? str(input.newText);
    if (before !== null && after !== null) {
      return { toolName: tool.name, before, after };
    }
  }
  if (tool.name === 'multi_replace_file_content' && Array.isArray(input.ReplacementChunks)) {
    const chunks = (input.ReplacementChunks as unknown[]).filter(
      (c): c is { TargetContent: string; ReplacementContent: string } =>
        Boolean(c) &&
        typeof (c as { TargetContent?: unknown }).TargetContent === 'string' &&
        typeof (c as { ReplacementContent?: unknown }).ReplacementContent === 'string',
    );
    if (chunks.length > 0) {
      return {
        toolName: tool.name,
        before: chunks.map((c) => c.TargetContent).join('\n⋯\n'),
        after: chunks.map((c) => c.ReplacementContent).join('\n⋯\n'),
      };
    }
  }
  if (tool.name === 'MultiEdit' && Array.isArray(input.edits)) {
    const edits = (input.edits as unknown[]).filter(
      (e): e is { old_string: string; new_string: string } =>
        Boolean(e) &&
        typeof (e as { old_string?: unknown }).old_string === 'string' &&
        typeof (e as { new_string?: unknown }).new_string === 'string',
    );
    if (edits.length > 0) {
      return {
        toolName: tool.name,
        before: edits.map((e) => e.old_string).join('\n⋯\n'),
        after: edits.map((e) => e.new_string).join('\n⋯\n'),
      };
    }
  }
  return null;
}

function candidateFilePathForTool(tool: ToolItem): string | null {
  if (tool.filePath) return tool.filePath;
  const input = tool.input;
  for (const key of ['file_path', 'path', 'TargetFile', 'target_file', 'notebook_path']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) return val;
  }
  return null;
}

interface ExtractedFileMutation {
  rawPath: string;
  hasFullWrite: boolean;
  inlineDiff: InlineToolDiff | null;
}

/**
 * Converts unified-diff / Codex `apply_patch` body lines (`' '`, `'-'`, `'+'`,
 * and `@@` hunk separators) into before/after snippets for `NoteDiffDialog`.
 */
function parseUnifiedHunkLines(
  bodyLines: readonly string[],
  toolName: string,
  mode: 'update' | 'add' | 'delete' = 'update',
): InlineToolDiff | null {
  const beforeHunks: string[] = [];
  const afterHunks: string[] = [];
  let curBefore: string[] = [];
  let curAfter: string[] = [];
  let sawDiffLine = false;

  const flush = (): void => {
    if (curBefore.length > 0 || curAfter.length > 0) {
      beforeHunks.push(curBefore.join('\n'));
      afterHunks.push(curAfter.join('\n'));
      curBefore = [];
      curAfter = [];
    }
  };

  for (const line of bodyLines) {
    if (line.startsWith('@@')) {
      flush();
      continue;
    }
    if (line === '*** End of File' || line.startsWith('\\ No newline')) {
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      continue;
    }
    if (line.startsWith('+')) {
      sawDiffLine = true;
      curAfter.push(line.slice(1));
    } else if (line.startsWith('-')) {
      sawDiffLine = true;
      curBefore.push(line.slice(1));
    } else if (line.startsWith(' ')) {
      sawDiffLine = true;
      const text = line.slice(1);
      curBefore.push(text);
      curAfter.push(text);
    } else if (mode === 'add') {
      sawDiffLine = true;
      curAfter.push(line);
    }
  }
  flush();

  if (!sawDiffLine) return null;
  return {
    toolName,
    before: mode === 'add' ? '' : beforeHunks.join('\n⋯\n'),
    after: mode === 'delete' ? '' : afterHunks.join('\n⋯\n'),
  };
}

/**
 * Parses Codex `apply_patch` text (`*** Update File:`, `*** Add File:`,
 * `*** Delete File:`, optional `*** Move to:`) and standard unified diffs
 * (`--- a/...` / `+++ b/...`) into per-file mutation entries.
 */
export function parseApplyPatchMutations(patchText: string, toolName = 'apply_patch'): ExtractedFileMutation[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const codexResults: ExtractedFileMutation[] = [];

  type ActiveSection = {
    path: string;
    mode: 'update' | 'add' | 'delete';
    body: string[];
  };
  let current: ActiveSection | null = null;
  let sawCodexHeader = false;

  const commitCodex = (): void => {
    if (!current) return;
    const inlineDiff = parseUnifiedHunkLines(current.body, toolName, current.mode);
    codexResults.push({
      rawPath: current.path,
      hasFullWrite: current.mode === 'add',
      inlineDiff,
    });
    current = null;
  };

  for (const line of lines) {
    if (line === '*** Begin Patch') continue;
    if (line === '*** End Patch') {
      commitCodex();
      break;
    }
    const updateMatch = /^\*\*\* Update File:\s*(.+)$/.exec(line);
    if (updateMatch) {
      sawCodexHeader = true;
      commitCodex();
      current = { path: updateMatch[1]!.trim(), mode: 'update', body: [] };
      continue;
    }
    const addMatch = /^\*\*\* Add File:\s*(.+)$/.exec(line);
    if (addMatch) {
      sawCodexHeader = true;
      commitCodex();
      current = { path: addMatch[1]!.trim(), mode: 'add', body: [] };
      continue;
    }
    const deleteMatch = /^\*\*\* Delete File:\s*(.+)$/.exec(line);
    if (deleteMatch) {
      sawCodexHeader = true;
      commitCodex();
      current = { path: deleteMatch[1]!.trim(), mode: 'delete', body: [] };
      continue;
    }
    const moveMatch = /^\*\*\* Move to:\s*(.+)$/.exec(line);
    if (moveMatch && current) {
      current.path = moveMatch[1]!.trim();
      continue;
    }
    if (current) {
      current.body.push(line);
    }
  }
  commitCodex();

  if (sawCodexHeader) {
    return codexResults;
  }

  // Fallback: standard unified diff (`--- a/path` / `+++ b/path`).
  const unifiedResults: ExtractedFileMutation[] = [];
  let uPath: string | null = null;
  let uMode: 'update' | 'add' | 'delete' = 'update';
  let uBody: string[] = [];

  const stripDiffPrefix = (raw: string): string => raw.replace(/^(?:a|b)\//, '').trim();
  const commitUnified = (): void => {
    if (!uPath) return;
    unifiedResults.push({
      rawPath: uPath,
      hasFullWrite: uMode === 'add',
      inlineDiff: parseUnifiedHunkLines(uBody, toolName, uMode),
    });
    uPath = null;
    uMode = 'update';
    uBody = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('--- ')) {
      const next = lines[i + 1];
      if (next && next.startsWith('+++ ')) {
        commitUnified();
        const fromRaw = line.slice(4).split('\t')[0]!.trim();
        const toRaw = next.slice(4).split('\t')[0]!.trim();
        if (fromRaw === '/dev/null' && toRaw !== '/dev/null') {
          uPath = stripDiffPrefix(toRaw);
          uMode = 'add';
        } else if (toRaw === '/dev/null' && fromRaw !== '/dev/null') {
          uPath = stripDiffPrefix(fromRaw);
          uMode = 'delete';
        } else if (toRaw !== '/dev/null') {
          uPath = stripDiffPrefix(toRaw);
          uMode = 'update';
        }
        i++;
        continue;
      }
    }
    if (uPath) {
      uBody.push(line);
    }
  }
  commitUnified();

  return unifiedResults;
}

function extractMutationsForTool(tool: ToolItem): ExtractedFileMutation[] {
  const input = tool.input;
  if (tool.name === 'apply_patch') {
    for (const key of ['patch', 'input', 'patchText', 'diff', 'raw_patch']) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim()) {
        const parsed = parseApplyPatchMutations(raw, tool.name);
        if (parsed.length > 0) return parsed;
      }
    }
  }

  if (tool.name === 'fileChange') {
    if (Array.isArray(input.changes) && input.changes.length > 0) {
      const out: ExtractedFileMutation[] = [];
      for (const item of input.changes) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.path !== 'string' || !rec.path.trim()) continue;
        const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : '';
        const mode: 'update' | 'add' | 'delete' =
          kind === 'add' || kind === 'create'
            ? 'add'
            : kind === 'delete' || kind === 'remove'
              ? 'delete'
              : 'update';
        const diffText = typeof rec.diff === 'string' ? rec.diff : null;
        const inlineDiff = diffText
          ? parseUnifiedHunkLines(diffText.replace(/\r\n/g, '\n').split('\n'), tool.name, mode)
          : null;
        out.push({
          rawPath: rec.path,
          hasFullWrite: mode === 'add',
          inlineDiff,
        });
      }
      if (out.length > 0) return out;
    }
    for (const key of ['patch', 'diff', 'input']) {
      const raw = input[key];
      if (typeof raw === 'string' && raw.trim()) {
        const parsed = parseApplyPatchMutations(raw, tool.name);
        if (parsed.length > 0) return parsed;
      }
    }
  }

  const singlePath = candidateFilePathForTool(tool);
  if (!singlePath) return [];
  return [
    {
      rawPath: singlePath,
      hasFullWrite: FULL_WRITE_TOOLS.has(tool.name),
      inlineDiff: extractInlineDiff(tool),
    },
  ];
}

/**
 * Derives vault-relative changed files from a coding-agent turn's tool calls.
 * Skips errored, denied, and still-awaiting-approval tool calls, deduplicates
 * by vault-relative path in first-seen order, and collects inline diffs.
 */
export function extractCodingTurnChangedFiles(
  leaves: readonly TranscriptItem[],
  vaultRootPath: string,
  options?: CodingTurnPathOptions,
): DerivedTurnChangedFile[] {
  const byKey = new Map<
    string,
    {
      relPath: string;
      inWorktree: boolean;
      worktreeBranch?: string;
      toolNames: Set<string>;
      inlineDiffs: InlineToolDiff[];
      hasFullWrite: boolean;
    }
  >();

  for (const leaf of leaves) {
    if (leaf.type !== 'tool') continue;
    if (!MUTATING_FILE_TOOLS.has(leaf.name)) continue;
    if (leaf.isError || leaf.denied || leaf.awaitingApproval) continue;
    // Only count completed tool calls (when `result !== null`), or in-flight if
    // a backend omitted tool_result on history replay — checking `result === null`
    // only while awaitingApproval would miss completed turns on some backends,
    // whereas `isError`/`denied`/`awaitingApproval` already exclude aborted calls.
    const mutations = extractMutationsForTool(leaf);
    for (const mutation of mutations) {
      const resolved = resolveVaultChangedFilePath(mutation.rawPath, vaultRootPath, options);
      if (!resolved) continue;

      const mapKey = `${resolved.inWorktree ? 'wt:' : 'main:'}${resolved.relPath}`;
      let entry = byKey.get(mapKey);
      if (!entry) {
        entry = {
          relPath: resolved.relPath,
          inWorktree: resolved.inWorktree,
          ...(resolved.worktreeBranch ? { worktreeBranch: resolved.worktreeBranch } : {}),
          toolNames: new Set<string>(),
          inlineDiffs: [],
          hasFullWrite: false,
        };
        byKey.set(mapKey, entry);
      }
      entry.toolNames.add(leaf.name);
      if (mutation.hasFullWrite || FULL_WRITE_TOOLS.has(leaf.name)) {
        entry.hasFullWrite = true;
      }
      if (mutation.inlineDiff) {
        entry.inlineDiffs.push(mutation.inlineDiff);
      }
    }
  }

  return Array.from(byKey.values()).map((entry) => {
    const toolNames = Array.from(entry.toolNames);
    const verb = entry.hasFullWrite && toolNames.length === 1 ? 'Wrote' : 'Edited';
    return {
      relPath: entry.relPath,
      toolNames,
      inlineDiffs: entry.inlineDiffs,
      hasFullWrite: entry.hasFullWrite,
      summary: `${verb} via ${toolNames.join(', ')}`,
      inWorktree: entry.inWorktree,
      ...(entry.worktreeBranch ? { worktreeBranch: entry.worktreeBranch } : {}),
    };
  });
}
