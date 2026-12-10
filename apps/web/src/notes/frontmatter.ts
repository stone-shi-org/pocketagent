/**
 * PA-188 (Notes 1): Lightweight, zero-dependency YAML frontmatter parser for
 * Obsidian notes.
 *
 * Extracts leading `--- ... ---` metadata into structured key/value properties
 * for the Read-mode Properties card, and returns the remaining markdown body
 * untouched so line endings and bytes in Edit mode are never altered.
 */

export type FrontmatterValue =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  | { kind: 'list'; items: string[] };

export interface FrontmatterProperty {
  key: string;
  value: FrontmatterValue;
}

export interface ParsedFrontmatter {
  properties: FrontmatterProperty[];
  body: string;
  raw: string | null;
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

function parseScalarValue(raw: string): FrontmatterValue {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed === '~') {
    return { kind: 'null' };
  }
  if (trimmed === 'true' || trimmed === 'false') {
    return { kind: 'boolean', value: trimmed === 'true' };
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return { kind: 'list', items: [] };
    const items = splitFlowList(inner).map(unquoteScalar).filter((s) => s.length > 0);
    return { kind: 'list', items };
  }
  // Keep quoted strings as strings even if they look numeric or boolean
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return { kind: 'string', value: unquoteScalar(trimmed) };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return { kind: 'number', value: num };
  }
  return { kind: 'string', value: trimmed };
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

/**
 * Splits a Markdown document into parsed YAML frontmatter properties and body.
 * Only recognizes frontmatter starting on line 1 with `---` (optional UTF-8 BOM
 * tolerated) and closed by `---` or `...` on its own line.
 */
export function parseFrontmatter(source: string): ParsedFrontmatter {
  const stripped = source.startsWith('\uFEFF') ? source.slice(1) : source;
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(stripped);
  if (!match) {
    // Also handle empty frontmatter (`---\n---`)
    const emptyMatch = /^---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(stripped);
    if (emptyMatch) {
      return { properties: [], body: stripped.slice(emptyMatch[0].length), raw: '' };
    }
    return { properties: [], body: source, raw: null };
  }

  const raw = match[1] ?? '';
  const body = stripped.slice(match[0].length);
  const lines = raw.split(/\r?\n/);
  const properties: FrontmatterProperty[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const keyMatch = /^([A-Za-z0-9_.\- ]+?):(?:[ \t]+(.*))?$/.exec(line);
    if (!keyMatch) continue;
    const key = keyMatch[1]!.trim();
    const rest = (keyMatch[2] ?? '').trim();

    if (rest.length > 0) {
      properties.push({ key, value: parseScalarValue(rest) });
      continue;
    }

    // Collect indented block list items (`  - foo` or `- foo`) or block scalar lines
    const listItems: string[] = [];
    const nestedLines: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const nextLine = lines[j]!;
      if (!nextLine.trim()) {
        j++;
        continue;
      }
      const listMatch = /^[ \t]*-[ \t]+(.*)$/.exec(nextLine);
      if (listMatch) {
        listItems.push(unquoteScalar(listMatch[1]!));
        j++;
        continue;
      }
      if (/^[ \t]+/.test(nextLine)) {
        nestedLines.push(nextLine.trim());
        j++;
        continue;
      }
      break;
    }
    i = j - 1;

    if (listItems.length > 0) {
      properties.push({ key, value: { kind: 'list', items: listItems } });
    } else if (nestedLines.length > 0) {
      properties.push({ key, value: { kind: 'string', value: nestedLines.join('\n') } });
    } else {
      properties.push({ key, value: { kind: 'null' } });
    }
  }

  return { properties, body, raw };
}

/**
 * Returns the 1-based line number in `source` where the Markdown body begins
 * (i.e. `1` when there is no leading YAML frontmatter, or the first line
 * immediately after the closing `---`/`...` delimiter).
 */
export function frontmatterBodyStartLine(source: string): number {
  const stripped = source.startsWith('\uFEFF') ? source.slice(1) : source;
  const match =
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(stripped) ??
    /^---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(stripped);
  if (!match) return 1;
  let newlines = 0;
  for (let i = 0; i < match[0].length; i++) {
    if (match[0].charCodeAt(i) === 10) newlines++;
  }
  return newlines + 1;
}
