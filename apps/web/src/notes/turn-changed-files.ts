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
}

export interface DerivedTurnChangedFile {
  relPath: string;
  toolNames: string[];
  inlineDiffs: InlineToolDiff[];
  hasFullWrite: boolean;
  summary: string;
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
 * Resolves a tool call's `filePath` into a clean vault-relative POSIX path, or
 * returns `null` if the path escapes the vault or points into internal metadata
 * directories (`.git/`, `.obsidian/`, `.pocketagent/`, `.worktrees/`).
 */
export function toVaultRelativePath(rawPath: string | null | undefined, vaultRootPath: string): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const normPath = trimmed.replace(/\\/g, '/');
  const normRoot = normalizeSlashes(vaultRootPath.trim());
  if (!normRoot) return null;

  let rel: string;
  if (normPath.startsWith('/') || /^[a-zA-Z]:\//.test(normPath)) {
    const prefix = `${normRoot}/`;
    if (!normPath.startsWith(prefix)) return null;
    rel = normPath.slice(prefix.length);
  } else {
    rel = normPath.replace(/^\.\//, '');
  }

  // Collapse `.` segments and reject any `..` traversal.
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

/**
 * Derives vault-relative changed files from a coding-agent turn's tool calls.
 * Skips errored, denied, and still-awaiting-approval tool calls, deduplicates
 * by vault-relative path in first-seen order, and collects inline diffs.
 */
export function extractCodingTurnChangedFiles(
  leaves: readonly TranscriptItem[],
  vaultRootPath: string,
): DerivedTurnChangedFile[] {
  const byPath = new Map<
    string,
    {
      relPath: string;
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
    const relPath = toVaultRelativePath(candidateFilePathForTool(leaf), vaultRootPath);
    if (!relPath) continue;

    let entry = byPath.get(relPath);
    if (!entry) {
      entry = {
        relPath,
        toolNames: new Set<string>(),
        inlineDiffs: [],
        hasFullWrite: false,
      };
      byPath.set(relPath, entry);
    }
    entry.toolNames.add(leaf.name);
    if (FULL_WRITE_TOOLS.has(leaf.name)) {
      entry.hasFullWrite = true;
    }
    const diff = extractInlineDiff(leaf);
    if (diff) {
      entry.inlineDiffs.push(diff);
    }
  }

  return Array.from(byPath.values()).map((entry) => {
    const toolNames = Array.from(entry.toolNames);
    const verb = entry.hasFullWrite && toolNames.length === 1 ? 'Wrote' : 'Edited';
    return {
      relPath: entry.relPath,
      toolNames,
      inlineDiffs: entry.inlineDiffs,
      hasFullWrite: entry.hasFullWrite,
      summary: `${verb} via ${toolNames.join(', ')}`,
    };
  });
}
