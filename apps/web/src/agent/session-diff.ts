/**
 * Pure parsing and formatting helpers for the web session Git diff viewer.
 *
 * Consumes `SessionDiffResponse` returned by `GET /api/sessions/:id/diff`
 * (PA-362, shared with the native iOS/macOS/Android diff viewers and the
 * `get_session_diff` MCP tool).
 */

import type { SessionDiffFile } from '@pocketagent/protocol';

export type UnifiedDiffLineKind = 'meta' | 'hunk' | 'add' | 'remove' | 'context';

export interface ParsedDiffLine {
  readonly kind: UnifiedDiffLineKind;
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface ParsedDiffSection {
  readonly oldPath: string;
  readonly newPath: string;
  /** Primary display/lookup path (prefers `newPath`, falling back to `oldPath`). */
  readonly path: string;
  readonly isBinary: boolean;
  readonly lines: readonly ParsedDiffLine[];
}

export interface SessionDiffTotals {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface SessionDiffStatusBadge {
  readonly label: string;
  readonly title: string;
  readonly className: string;
}

/**
 * Extracts a human-readable branch summary from the leading `## ...` line of
 * `git status --porcelain=v1 --branch`, or `null` when absent.
 */
export function parseSessionDiffBranch(status: string): string | null {
  if (!status) return null;
  const firstLine = status.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine.startsWith('## ')) return null;
  const raw = firstLine.slice(3).trim();
  if (!raw) return null;
  if (raw.startsWith('No commits yet on ')) {
    return `${raw.slice('No commits yet on '.length).trim()} (no commits)`;
  }
  if (raw.startsWith('Initial commit on ')) {
    return `${raw.slice('Initial commit on '.length).trim()} (no commits)`;
  }
  return raw;
}

/** Decodes a C-quoted git path (without surrounding quotes) including octal UTF-8 bytes. */
function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < quoted.length; i++) {
    const ch = quoted[i]!;
    if (ch !== '\\' || i + 1 >= quoted.length) {
      for (const b of encoder.encode(ch)) bytes.push(b);
      continue;
    }
    const next = quoted[i + 1]!;
    if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 2 < quoted.length && quoted[i + 2]! >= '0' && quoted[i + 2]! <= '7') {
        oct += quoted[i + 2]!;
        if (i + 3 < quoted.length && quoted[i + 3]! >= '0' && quoted[i + 3]! <= '7') {
          oct += quoted[i + 3]!;
        }
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += oct.length;
      continue;
    }
    const escaped: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      f: 0x0c,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      v: 0x0b,
      '\\': 0x5c,
      '"': 0x22,
    };
    const code = escaped[next];
    if (code !== undefined) {
      bytes.push(code);
    } else {
      for (const b of encoder.encode(next)) bytes.push(b);
    }
    i += 1;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? unquoteGitPath(trimmed.slice(1, -1))
      : trimmed;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffGitHeader(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice('diff --git '.length);
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ') i++;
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
      tokens.push(rest.slice(i, j));
      i = j;
    } else if (tokens.length === 0) {
      // Unquoted paths with spaces: locate the ` b/` boundary before the second path.
      const splitIdx = rest.indexOf(' b/', i);
      const splitQuotedIdx = rest.indexOf(' "b/', i);
      const boundary =
        splitIdx !== -1 && (splitQuotedIdx === -1 || splitIdx < splitQuotedIdx)
          ? splitIdx
          : splitQuotedIdx !== -1
            ? splitQuotedIdx
            : rest.indexOf(' ', i);
      if (boundary === -1) return null;
      tokens.push(rest.slice(i, boundary));
      i = boundary + 1;
    } else {
      tokens.push(rest.slice(i));
      i = rest.length;
    }
  }
  if (tokens.length !== 2) return null;
  return {
    oldPath: stripDiffPrefix(tokens[0]!, 'a/'),
    newPath: stripDiffPrefix(tokens[1]!, 'b/'),
  };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Splits a raw unified `git diff` into per-file sections with 1-based old/new
 * line numbers populated for every hunk line.
 */
export function parseUnifiedDiffSections(rawDiff: string): ParsedDiffSection[] {
  if (!rawDiff.trim()) return [];

  const rawLines = rawDiff.split('\n');
  const sections: {
    oldPath: string;
    newPath: string;
    isBinary: boolean;
    lines: ParsedDiffLine[];
  }[] = [];

  let current: (typeof sections)[number] | null = null;
  let oldCursor = 0;
  let newCursor = 0;
  let inHunk = false;

  const ensureSection = (oldPath: string, newPath: string): (typeof sections)[number] => {
    const sec = { oldPath, newPath, isBinary: false, lines: [] as ParsedDiffLine[] };
    sections.push(sec);
    current = sec;
    inHunk = false;
    return sec;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    // Drop the trailing empty element produced by a final newline.
    if (i === rawLines.length - 1 && line === '') continue;

    if (line.startsWith('diff --git ')) {
      const parsed = parseDiffGitHeader(line);
      if (parsed) {
        ensureSection(parsed.oldPath, parsed.newPath);
        continue;
      }
    }

    if (!current) {
      ensureSection('', '');
    }
    const sec = current!;

    if (!inHunk) {
      if (line.startsWith('rename from ')) {
        sec.oldPath = stripDiffPrefix(line.slice('rename from '.length), 'a/');
        sec.lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
        continue;
      }
      if (line.startsWith('rename to ')) {
        sec.newPath = stripDiffPrefix(line.slice('rename to '.length), 'b/');
        sec.lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
        continue;
      }
      if (
        (line.startsWith('Binary files ') && line.endsWith(' differ')) ||
        line === 'GIT binary patch'
      ) {
        sec.isBinary = true;
        sec.lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldCursor = Number.parseInt(hunkMatch[1]!, 10);
      newCursor = Number.parseInt(hunkMatch[2]!, 10);
      inHunk = true;
      sec.lines.push({ kind: 'hunk', text: line, oldLine: null, newLine: null });
      continue;
    }

    if (inHunk) {
      if (line.startsWith('+')) {
        sec.lines.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: newCursor++ });
        continue;
      }
      if (line.startsWith('-')) {
        sec.lines.push({ kind: 'remove', text: line.slice(1), oldLine: oldCursor++, newLine: null });
        continue;
      }
      if (line.startsWith(' ')) {
        sec.lines.push({
          kind: 'context',
          text: line.slice(1),
          oldLine: oldCursor++,
          newLine: newCursor++,
        });
        continue;
      }
      if (line.startsWith('\\')) {
        sec.lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
        continue;
      }
    }

    // Header/metadata lines (index, ---/+++, file mode, binary payload lines, or truncation note).
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      continue;
    }
    sec.lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
  }

  return sections.map((sec) => ({
    oldPath: sec.oldPath,
    newPath: sec.newPath,
    path: sec.newPath || sec.oldPath || 'diff',
    isBinary: sec.isBinary,
    lines: sec.lines,
  }));
}

export function summarizeSessionDiffTotals(files: readonly SessionDiffFile[]): SessionDiffTotals {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    if (typeof file.additions === 'number' && file.additions > 0) additions += file.additions;
    if (typeof file.deletions === 'number' && file.deletions > 0) deletions += file.deletions;
  }
  return { fileCount: files.length, additions, deletions };
}

export function statusBadgeForFile(file: SessionDiffFile): SessionDiffStatusBadge {
  switch (file.status) {
    case 'added':
      return { label: 'A', title: 'Added', className: 'status-added' };
    case 'untracked':
      return { label: '?', title: 'Untracked', className: 'status-added' };
    case 'deleted':
      return { label: 'D', title: 'Deleted', className: 'status-deleted' };
    case 'renamed':
      return { label: 'R', title: 'Renamed', className: 'status-renamed' };
    case 'copied':
      return { label: 'C', title: 'Copied', className: 'status-renamed' };
    case 'unmerged':
      return { label: 'U', title: 'Unmerged', className: 'status-deleted' };
    case 'typechanged':
      return { label: 'T', title: 'Type changed', className: 'status-modified' };
    case 'modified':
      return { label: 'M', title: 'Modified', className: 'status-modified' };
    default:
      return {
        label: (file.code.trim()[0] ?? 'M').toUpperCase(),
        title: file.status,
        className: 'status-modified',
      };
  }
}

export function formatDiffLineReference(filePath: string, lineNumber: number | null): string {
  return typeof lineNumber === 'number' && lineNumber > 0 ? `${filePath}:${lineNumber}` : filePath;
}
