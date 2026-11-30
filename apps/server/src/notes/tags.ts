/**
 * PA-192 (Notes 5): Lightweight Obsidian-compatible tag extraction and matching.
 *
 * Extracts tags from both YAML frontmatter (`tags:` / `tag:` as flow arrays,
 * block lists, or comma/space-separated scalars) and inline `#tag` /
 * `#nested/tag` markers in Markdown bodies while skipping fenced code blocks,
 * inline code spans, ATX headings, URL fragments, and pure numeric `#123`
 * references (matching `apps/web/src/notes/note-markdown.ts`).
 */

const HAS_NON_DIGIT = /[^\d]/;
const VALID_TAG_RE = /^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+$/u;

/**
 * Normalizes a tag filter or extracted tag value: trims whitespace, strips
 * leading `#` characters, collapses trailing slashes, and lowercases.
 * Returns `null` when the string is empty or not a valid Obsidian tag.
 */
export function normalizeNoteTag(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#+/, '').replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!cleaned) return null;
  if (!HAS_NON_DIGIT.test(cleaned)) return null;
  if (!VALID_TAG_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Matches a candidate normalized tag against a normalized filter tag using
 * Obsidian's nested-tag semantics (`project` matches `project` and
 * `project/alpha`, but not `projects`).
 */
export function noteTagMatches(candidateTag: string, filterTag: string): boolean {
  return candidateTag === filterTag || candidateTag.startsWith(`${filterTag}/`);
}

/** Returns true if any tag in `noteTags` matches `filterTag`. */
export function noteHasTag(noteTags: readonly string[], filterTag: string): boolean {
  const normalizedFilter = normalizeNoteTag(filterTag);
  if (!normalizedFilter) return false;
  return noteTags.some((tag) => noteTagMatches(tag, normalizedFilter));
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitFlowList(inner: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function addRawTagTokens(raw: string, out: Set<string>): void {
  const unquoted = unquoteScalar(raw);
  if (!unquoted || unquoted === 'null' || unquoted === '~') return;
  // Frontmatter `tags: foo, bar` or `tags: "#foo #bar"` may list multiple tags in one scalar.
  for (const part of unquoted.split(/[,\s]+/)) {
    const norm = normalizeNoteTag(part);
    if (norm) out.add(norm);
  }
}

function parseFrontmatterAndBody(source: string): { frontmatterRaw: string | null; body: string } {
  const stripped = source.startsWith('\uFEFF') ? source.slice(1) : source;
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(stripped);
  if (match) {
    return { frontmatterRaw: match[1] ?? '', body: stripped.slice(match[0].length) };
  }
  const emptyMatch = /^---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(stripped);
  if (emptyMatch) {
    return { frontmatterRaw: '', body: stripped.slice(emptyMatch[0].length) };
  }
  return { frontmatterRaw: null, body: stripped };
}

function extractFrontmatterTags(frontmatterRaw: string, out: Set<string>): void {
  const lines = frontmatterRaw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const keyMatch = /^([A-Za-z0-9_.\- ]+?):(?:[ \t]+(.*))?$/.exec(line);
    if (!keyMatch) continue;
    const key = keyMatch[1]!.trim().toLowerCase();
    const rest = (keyMatch[2] ?? '').trim();

    if (key !== 'tags' && key !== 'tag') {
      continue;
    }

    if (rest.length > 0) {
      if (rest.startsWith('[') && rest.endsWith(']')) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const item of splitFlowList(inner)) {
            addRawTagTokens(item, out);
          }
        }
      } else {
        addRawTagTokens(rest, out);
      }
      continue;
    }

    // Indented block list under `tags:` (`  - foo` or `- foo`)
    let j = i + 1;
    while (j < lines.length) {
      const nextLine = lines[j]!;
      if (!nextLine.trim()) {
        j++;
        continue;
      }
      const listMatch = /^[ \t]*-[ \t]+(.*)$/.exec(nextLine);
      if (listMatch) {
        addRawTagTokens(listMatch[1]!, out);
        j++;
        continue;
      }
      if (/^[ \t]+/.test(nextLine)) {
        addRawTagTokens(nextLine.trim(), out);
        j++;
        continue;
      }
      break;
    }
    i = j - 1;
  }
}

/**
 * Removes fenced code blocks (` ``` ` / `~~~`) line by line and strips inline
 * backtick code spans so tags inside code examples are ignored.
 */
function stripMarkdownCode(body: string): string {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === null) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        const marker = open[1]!;
        fenceChar = marker[0] as '`' | '~';
        fenceLen = marker.length;
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = fenceChar === '`' ? /^`{3,}[ \t]*$/ : /^~{3,}[ \t]*$/;
      if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  // Strip inline code spans (`...`, ``...``) on each remaining line.
  return kept
    .join('\n')
    .replace(/(`+)[^`\n]*?\1/g, ' ');
}

/**
 * Extracts all unique normalized lowercase tags from a Markdown note's YAML
 * frontmatter and inline `#tag` / `#nested/tag` references.
 */
export function extractNoteTags(markdown: string): string[] {
  const out = new Set<string>();
  const { frontmatterRaw, body } = parseFrontmatterAndBody(markdown);
  if (frontmatterRaw) {
    extractFrontmatterTags(frontmatterRaw, out);
  }
  const stripped = stripMarkdownCode(body);
  // Match `#tag` or `#nested/tag` at start-of-line or preceded by whitespace or opening punctuation.
  // Excludes headings (`# Heading` has whitespace after `#`), URLs (`https://a.b#frag`),
  // and pure numeric tokens (`#123`).
  const inlineRe = /(?:^|[\s([{"'])#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gmu;
  let match: RegExpExecArray | null;
  while ((match = inlineRe.exec(stripped)) !== null) {
    const norm = normalizeNoteTag(match[1]!);
    if (norm) out.add(norm);
  }
  return [...out];
}
