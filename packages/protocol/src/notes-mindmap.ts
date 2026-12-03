/**
 * PA-208 (Notes v2 6): Enhancing Mindmap (v0.2.5) & Markmind (v3.7.5)
 * Markdown parser, minimal line-splicer, and template generator.
 *
 * Borrowed plugin format: carries NO PocketAgent format-version stamp.
 *
 * Format verified against upstream `MarkMindCkm/obsidian-enhancing-mindmap`
 * (v0.2.5) and `MarkMindCkm/obsidian-markmind` (v3.7.5):
 * - Frontmatter `mindmap-plugin: basic` (shared by Enhancing Mindmap and
 *   Markmind basic / outline / table modes): standard Markdown ATX headings
 *   (`#`..`######`) and nested lists (`-`, `*`, `+`, ordered `1.`), with
 *   optional trailing Obsidian block IDs (` ^<id>`) that Enhancing Mindmap
 *   uses to mark collapsed nodes.
 * - Frontmatter `mindmap-plugin: rich` (Markmind rich mode): embeds JSON
 *   payload (not Markdown-based); detected so the UI falls back to plain
 *   Markdown with an explanatory note.
 * - Fenced code blocks (`mindmap` / `markmap`): read-only Markdown trees
 *   without frontmatter.
 *
 * Every edit operates directly on the original line array and splices ONLY
 * the affected lines, leaving untouched lines, frontmatter, block IDs,
 * unknown content, and line endings byte-identical (PA-194 / PA-202).
 */

export const MINDMAP_FRONTMATTER_KEY = 'mindmap-plugin';
export const MINDMAP_FENCE_LANGUAGES = ['mindmap', 'markmap'] as const;

export type MindMapPluginMode = 'basic' | 'rich' | 'other' | null;
export type MindMapNodeKind = 'virtual' | 'heading' | 'list';
export type MindMapMovePosition = 'inside' | 'before' | 'after';

export interface MindMapStyle {
  eol: '\n' | '\r\n';
  /** Highest ATX heading level before switching to nested lists (default 2, matching Enhancing Mindmap `headLevel: 2`). */
  headingCutoff: number;
  /** Dominant unordered list bullet marker (`'-'`, `'*'`, or `'+'`). */
  listBullet: string;
  /** Single indentation unit for nested list items (default `'\t'`, matching Enhancing Mindmap). */
  indentUnit: string;
  /** True when non-first headings in the note are preceded by a blank line. */
  blankLineBeforeHeading: boolean;
}

export interface MindMapNode {
  /** Snapshot-local unique ID (`'virtual-root'` or `'line:<startLine>'`). */
  id: string;
  kind: MindMapNodeKind;
  /** Depth in the rendered tree (`0` for root). */
  depth: number;
  /** 0-based inclusive start line in source (`-1` for virtual root). */
  startLine: number;
  /** 0-based exclusive end line of this node's own content lines (`-1` for virtual root). */
  endLine: number;
  /** 0-based exclusive end line covering this node and all of its descendants (`-1` for virtual root). */
  subtreeEndLine: number;
  /** Exact raw source lines of this node's own lines (without EOLs). */
  rawLines: string[];
  /** Display/editable Markdown text (without heading `#` / list prefix or trailing ` ^block-id`). */
  text: string;
  /** ATX heading level `1..6` when `kind === 'heading'`, otherwise `0`. */
  headingLevel: number;
  /** Exact leading indentation string when `kind === 'list'`, otherwise `''`. */
  rawIndent: string;
  /** Visual column width of `rawIndent` (tabs expanded to 4-column stops). */
  indentColumns: number;
  /** List marker (`'-'`, `'*'`, `'+'`, `'1.'`, etc.) when `kind === 'list'`, otherwise `''`. */
  bullet: string;
  /** Optional trailing Obsidian block ID (without leading `^`). */
  blockId: string | null;
  /** True when `blockId` was present (Enhancing Mindmap uses trailing ` ^id` for collapsed nodes). */
  collapsedByBlockId: boolean;
  /** Parent node ID, or `null` for the tree root. */
  parentId: string | null;
  /** Ordered child nodes. */
  children: MindMapNode[];
}

export interface ParsedMindMap {
  /** Raw frontmatter value of `mindmap-plugin`, or `null` when absent. */
  pluginValue: string | null;
  /** Classified mode (`'basic'`, `'rich'`, `'other'`, or `null`). */
  mode: MindMapPluginMode;
  /** Optional Markmind `display-mode` frontmatter value (e.g. `'outline'`, `'table'`). */
  displayMode: string | null;
  /** 0-based inclusive end line of frontmatter (`---`), or `-1` when absent. */
  frontmatterEndLine: number;
  /** True when the body parsed into at least one real heading or list node. */
  hasTree: boolean;
  /** True when non-whitespace body content exists that contains no headings or list items. */
  unparseableBody: boolean;
  /** Total count of real (non-virtual) nodes in the tree. */
  nodeCount: number;
  /** Detected style conventions used when inserting or re-leveling nodes. */
  style: MindMapStyle;
  /** Root node of the tree, or `null` when the body has no parseable nodes. */
  root: MindMapNode | null;
  /** Flat map of node ID -> node for fast lookup. */
  nodesById: Record<string, MindMapNode>;
}

export interface MindMapSpliceResult {
  content: string;
  changed: boolean;
  /** 0-based start line of the newly inserted or moved node, when applicable. */
  targetStartLine?: number;
}

interface SourceLine {
  text: string;
  eol: string;
}

function splitLinesPreservingEol(source: string): SourceLine[] {
  const out: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 13 /* \r */ && source.charCodeAt(i + 1) === 10 /* \n */) {
      out.push({ text: source.slice(start, i), eol: '\r\n' });
      i++;
      start = i + 1;
    } else if (ch === 10 /* \n */) {
      out.push({ text: source.slice(start, i), eol: '\n' });
      start = i + 1;
    }
  }
  if (start < source.length || out.length === 0) {
    out.push({ text: source.slice(start), eol: '' });
  }
  return out;
}

function joinSourceLines(lines: readonly SourceLine[]): string {
  let out = '';
  for (const line of lines) {
    out += line.text + line.eol;
  }
  return out;
}

function detectDominantEol(lines: readonly SourceLine[]): '\n' | '\r\n' {
  for (const l of lines) {
    if (l.eol === '\r\n') return '\r\n';
    if (l.eol === '\n') return '\n';
  }
  return '\n';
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

function parseMindMapFrontmatterFromLines(lines: readonly SourceLine[]): {
  endLine: number;
  pluginValue: string | null;
  mode: MindMapPluginMode;
  displayMode: string | null;
} {
  if (lines.length === 0) {
    return { endLine: -1, pluginValue: null, mode: null, displayMode: null };
  }
  const first = lines[0]!.text.startsWith('\uFEFF') ? lines[0]!.text.slice(1) : lines[0]!.text;
  if (!/^---[ \t]*$/.test(first)) {
    return { endLine: -1, pluginValue: null, mode: null, displayMode: null };
  }

  let endLine = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!.text)) {
      endLine = i;
      break;
    }
  }
  if (endLine < 0) {
    return { endLine: -1, pluginValue: null, mode: null, displayMode: null };
  }

  let pluginValue: string | null = null;
  let displayMode: string | null = null;

  for (let i = 1; i < endLine; i++) {
    const line = lines[i]!.text;
    const pm = /^[ \t]*mindmap-plugin[ \t]*:(?:[ \t]*(.*))?$/i.exec(line);
    if (pm) {
      const val = unquoteScalar(pm[1] ?? '');
      if (val && val.toLowerCase() !== 'false' && val.toLowerCase() !== 'null' && val !== '~') {
        pluginValue = val;
      }
      continue;
    }
    const dm = /^[ \t]*display-mode[ \t]*:(?:[ \t]*(.*))?$/i.exec(line);
    if (dm) {
      const val = unquoteScalar(dm[1] ?? '');
      if (val && val.toLowerCase() !== 'null' && val !== '~') {
        displayMode = val;
      }
    }
  }

  let mode: MindMapPluginMode = null;
  if (pluginValue !== null) {
    const lower = pluginValue.toLowerCase();
    if (lower === 'basic') mode = 'basic';
    else if (lower === 'rich') mode = 'rich';
    else mode = 'other';
  }

  return { endLine, pluginValue, mode, displayMode };
}

/**
 * Fast frontmatter check matching Enhancing Mindmap v0.2.5 / Markmind v3.7.5:
 * returns the classified mode (`'basic'`, `'rich'`, `'other'`) or `null` when
 * `mindmap-plugin` is absent or falsy.
 */
export function detectMindMapFrontmatterMode(markdown: string): MindMapPluginMode {
  const lines = splitLinesPreservingEol(markdown);
  return parseMindMapFrontmatterFromLines(lines).mode;
}

/**
 * Generates a new mind map note in Enhancing Mindmap v0.2.5's exact template
 * format (`mindmap-plugin: basic` frontmatter, `#` root heading, `##` branches,
 * tab-indented `-` lists). Carries NO PocketAgent format-version stamp.
 */
export function createNewMindMapMarkdown(title = 'Central Topic'): string {
  const cleanTitle = title.trim() || 'Central Topic';
  return [
    '---',
    '',
    `${MINDMAP_FRONTMATTER_KEY}: basic`,
    '',
    '---',
    '',
    `# ${cleanTitle}`,
    '',
    '## Main Branch',
    '- Subtopic',
    '',
  ].join('\n');
}

const HEADING_RE = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const LIST_ITEM_RE = /^([ \t]*)([-*+]|\d+[.)])(?:([ \t]+)(.*)|[ \t]*)$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const THEMATIC_BREAK_RE = /^[ \t]*(?:\*[ \t]*\*[ \t]*\*[ \t*]*|-[ \t]*-[ \t]*-[ \t-]*|_[ \t]*_[ \t]*_[ \t_]*)$/;
const BLOCKQUOTE_RE = /^[ \t]*>/;

function computeIndentColumns(indent: string): number {
  let cols = 0;
  for (let i = 0; i < indent.length; i++) {
    if (indent[i] === '\t') {
      cols += 4 - (cols % 4);
    } else {
      cols += 1;
    }
  }
  return cols;
}

function stripClosingAtxHashes(text: string): string {
  // CommonMark: optional closing sequence of `#` preceded by space/tab.
  return text.replace(/[ \t]+#+[ \t]*$/, '').trimEnd();
}

function extractTrailingBlockId(line: string): { text: string; blockId: string | null } {
  const m = /^(.+?)[ \t]+\^([A-Za-z0-9-]+)[ \t]*$/.exec(line);
  if (!m?.[1] || !m[2]) return { text: line, blockId: null };
  return {
    text: m[1].trimEnd(),
    blockId: m[2],
  };
}

function detectStyle(
  lines: readonly SourceLine[],
  allRealNodes: readonly MindMapNode[],
  eol: '\n' | '\r\n',
): MindMapStyle {
  let maxHeadingLevel = 0;
  let headingWithListChildMax = 0;
  const bulletCounts = new Map<string, number>();
  let tabCount = 0;
  let spaceIndentStep: string | null = null;
  let headingsWithBlankBefore = 0;
  let nonFirstHeadingCount = 0;
  let seenFirstHeading = false;

  const nodeById = new Map<string, MindMapNode>();
  for (const n of allRealNodes) nodeById.set(n.id, n);

  for (const node of allRealNodes) {
    if (node.kind === 'heading') {
      if (node.headingLevel > maxHeadingLevel) {
        maxHeadingLevel = node.headingLevel;
      }
      if (seenFirstHeading) {
        nonFirstHeadingCount++;
        if (node.startLine > 0 && lines[node.startLine - 1]!.text.trim().length === 0) {
          headingsWithBlankBefore++;
        }
      } else {
        seenFirstHeading = true;
      }
      if (node.children.some((c) => c.kind === 'list')) {
        if (node.headingLevel > headingWithListChildMax) {
          headingWithListChildMax = node.headingLevel;
        }
      }
    } else if (node.kind === 'list') {
      if (node.bullet === '-' || node.bullet === '*' || node.bullet === '+') {
        bulletCounts.set(node.bullet, (bulletCounts.get(node.bullet) ?? 0) + 1);
      }
      if (node.rawIndent.includes('\t')) {
        tabCount++;
      } else if (node.rawIndent.length > 0) {
        const parent = node.parentId ? nodeById.get(node.parentId) : undefined;
        if (parent && parent.kind === 'list' && node.rawIndent.startsWith(parent.rawIndent)) {
          const step = node.rawIndent.slice(parent.rawIndent.length);
          if (step.length > 0 && (!spaceIndentStep || step.length < spaceIndentStep.length)) {
            spaceIndentStep = step;
          }
        } else if (!spaceIndentStep) {
          spaceIndentStep = node.rawIndent;
        }
      }
    }
  }

  let listBullet = '-';
  let bestCount = 0;
  for (const [b, count] of bulletCounts) {
    if (count > bestCount) {
      bestCount = count;
      listBullet = b;
    }
  }

  // If the file uses headings, default cutoff is at least 2 (Enhancing Mindmap's default
  // `headLevel: 2`) unless a level-1 heading already has direct list children.
  let headingCutoff: number;
  if (maxHeadingLevel === 0) {
    headingCutoff = 0;
  } else if (headingWithListChildMax > 0) {
    headingCutoff = headingWithListChildMax;
  } else {
    headingCutoff = Math.max(2, maxHeadingLevel);
  }

  const indentUnit = tabCount > 0 ? '\t' : (spaceIndentStep ?? '\t');
  const blankLineBeforeHeading =
    nonFirstHeadingCount === 0 ? true : headingsWithBlankBefore * 2 >= nonFirstHeadingCount;

  return {
    eol,
    headingCutoff,
    listBullet,
    indentUnit,
    blankLineBeforeHeading,
  };
}

function finalizeSubtreeBoundsAndDepths(
  node: MindMapNode,
  depth: number,
  nodesById: Record<string, MindMapNode>,
): void {
  node.depth = depth;
  nodesById[node.id] = node;
  for (const child of node.children) {
    child.parentId = node.id;
    finalizeSubtreeBoundsAndDepths(child, depth + 1, nodesById);
  }
  if (node.kind !== 'virtual') {
    if (node.children.length > 0) {
      const lastChild = node.children[node.children.length - 1]!;
      node.subtreeEndLine = Math.max(node.endLine, lastChild.subtreeEndLine);
    } else {
      node.subtreeEndLine = node.endLine;
    }
  }
}

export interface ParseMindMapOptions {
  /** Fallback label for a virtual root when a note/fence has multiple top-level nodes. */
  fallbackTitle?: string;
  /** When true, skips YAML frontmatter detection (used for fenced `mindmap`/`markmap` blocks). */
  ignoreFrontmatter?: boolean;
}

/**
 * Parses an Enhancing Mindmap / Markmind basic Markdown note (or fenced
 * `mindmap` / `markmap` block) into a hierarchical tree with exact 0-based
 * line spans for minimal-splice editing.
 */
export function parseMindMap(markdown: string, options: ParseMindMapOptions = {}): ParsedMindMap {
  const lines = splitLinesPreservingEol(markdown);
  const eol = detectDominantEol(lines);

  const fm = options.ignoreFrontmatter
    ? { endLine: -1, pluginValue: null, mode: null as MindMapPluginMode, displayMode: null }
    : parseMindMapFrontmatterFromLines(lines);

  const bodyStart = fm.endLine >= 0 ? fm.endLine + 1 : 0;

  // Markmind `rich` mode embeds JSON rather than a Markdown heading/list tree.
  if (fm.mode === 'rich') {
    return {
      pluginValue: fm.pluginValue,
      mode: fm.mode,
      displayMode: fm.displayMode,
      frontmatterEndLine: fm.endLine,
      hasTree: false,
      unparseableBody: false,
      nodeCount: 0,
      style: {
        eol,
        headingCutoff: 2,
        listBullet: '-',
        indentUnit: '\t',
        blankLineBeforeHeading: true,
      },
      root: null,
      nodesById: {},
    };
  }

  const topLevelNodes: MindMapNode[] = [];
  const allRealNodes: MindMapNode[] = [];
  const headingStack: MindMapNode[] = [];
  let listStack: MindMapNode[] = [];
  let hasNonBlankBody = false;

  let i = bodyStart;
  while (i < lines.length) {
    const rawLine = lines[i]!.text;
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
      i++;
      continue;
    }

    hasNonBlankBody = true;

    // Skip top-level fenced code blocks so `#` comments or `-` lines inside them
    // are never mistaken for mind map nodes.
    const fenceOpen = FENCE_OPEN_RE.exec(rawLine);
    if (fenceOpen && computeIndentColumns(fenceOpen[1]!) <= 3) {
      const marker = fenceOpen[2]!;
      const fenceChar = marker[0]!;
      const fenceLen = marker.length;
      const info = fenceOpen[3] ?? '';
      if (!(fenceChar === '`' && info.includes('`'))) {
        const closeRe =
          fenceChar === '`'
            ? new RegExp(`^[ \\t]*\`{${fenceLen},}[ \\t]*$`)
            : new RegExp(`^[ \\t]*~{${fenceLen},}[ \\t]*$`);
        let j = i + 1;
        while (j < lines.length && !closeRe.test(lines[j]!.text)) {
          j++;
        }
        i = j < lines.length ? j + 1 : lines.length;
        continue;
      }
    }

    // 1. ATX Heading
    const headingMatch = HEADING_RE.exec(rawLine);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const bodyRaw = stripClosingAtxHashes(headingMatch[2] ?? '');
      const { text, blockId } = extractTrailingBlockId(bodyRaw);

      const node: MindMapNode = {
        id: `line:${i}`,
        kind: 'heading',
        depth: 0,
        startLine: i,
        endLine: i + 1,
        subtreeEndLine: i + 1,
        rawLines: [rawLine],
        text,
        headingLevel: level,
        rawIndent: '',
        indentColumns: 0,
        bullet: '',
        blockId,
        collapsedByBlockId: blockId !== null,
        parentId: null,
        children: [],
      };

      // Headings close any active list hierarchy.
      listStack = [];
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.headingLevel >= level) {
        headingStack.pop();
      }

      if (headingStack.length > 0) {
        const parent = headingStack[headingStack.length - 1]!;
        node.parentId = parent.id;
        parent.children.push(node);
      } else {
        topLevelNodes.push(node);
      }

      headingStack.push(node);
      allRealNodes.push(node);
      i++;
      continue;
    }

    // 2. List item (unordered `-`, `*`, `+` or ordered `1.`, `1)`)
    // Avoid misclassifying thematic breaks like `---` or `* * *` as list items.
    if (!THEMATIC_BREAK_RE.test(rawLine)) {
      const listMatch = LIST_ITEM_RE.exec(rawLine);
      if (listMatch) {
        const rawIndent = listMatch[1] ?? '';
        const bullet = listMatch[2]!;
        const firstRest = listMatch[4] ?? '';
        const indentColumns = computeIndentColumns(rawIndent);

        // Consume continuation lines belonging to this list item (indented lines,
        // indented fenced code blocks, or immediate non-list/non-heading lines).
        let j = i + 1;
        while (j < lines.length) {
          const nextLine = lines[j]!.text;
          const nextTrimmed = nextLine.trim();
          if (nextTrimmed.length === 0) {
            // Blank line continues this list item only if followed by a line indented
            // strictly deeper than this item that is NOT itself a list item.
            let k = j + 1;
            while (k < lines.length && lines[k]!.text.trim().length === 0) k++;
            if (k < lines.length) {
              const afterBlank = lines[k]!.text;
              const afterIndentMatch = /^([ \t]*)/.exec(afterBlank);
              const afterCols = computeIndentColumns(afterIndentMatch?.[1] ?? '');
              if (
                afterCols > indentColumns &&
                !HEADING_RE.test(afterBlank) &&
                !THEMATIC_BREAK_RE.test(afterBlank) &&
                !LIST_ITEM_RE.test(afterBlank)
              ) {
                j = k;
                continue;
              }
            }
            break;
          }

          if (HEADING_RE.test(nextLine) || THEMATIC_BREAK_RE.test(nextLine) || LIST_ITEM_RE.test(nextLine)) {
            break;
          }

          // Indented fenced code block inside a list item (Enhancing Mindmap supports this).
          const contFence = FENCE_OPEN_RE.exec(nextLine);
          if (contFence) {
            const cIndent = computeIndentColumns(contFence[1]!);
            if (cIndent >= indentColumns) {
              const cMarker = contFence[2]!;
              const cChar = cMarker[0]!;
              const cLen = cMarker.length;
              const cInfo = contFence[3] ?? '';
              if (!(cChar === '`' && cInfo.includes('`'))) {
                const closeRe =
                  cChar === '`'
                    ? new RegExp(`^[ \\t]*\`{${cLen},}[ \\t]*$`)
                    : new RegExp(`^[ \\t]*~{${cLen},}[ \\t]*$`);
                let k = j + 1;
                while (k < lines.length && !closeRe.test(lines[k]!.text)) {
                  k++;
                }
                j = k < lines.length ? k + 1 : lines.length;
                continue;
              }
            }
          }

          const nextIndentMatch = /^([ \t]*)/.exec(nextLine);
          const nextCols = computeIndentColumns(nextIndentMatch?.[1] ?? '');
          // Continuation line: indented at or deeper than this list item (Enhancing Mindmap
          // writes multiline continuations at `${space}` or `${space}  `), and not a blockquote
          // at column 0 unless indented.
          if (nextCols > indentColumns || (nextCols === indentColumns && !BLOCKQUOTE_RE.test(nextLine))) {
            j++;
            continue;
          }
          break;
        }

        const rawItemLines = lines.slice(i, j).map((l) => l.text);
        const contBodyLines = rawItemLines.slice(1).map((line) => {
          if (line.trim().length === 0) return '';
          if (rawIndent.length > 0 && line.startsWith(rawIndent)) {
            return line.slice(rawIndent.length).replace(/^(?: {1,2}|\t)/, '');
          }
          return line.replace(/^(?: {1,2}|\t)/, '');
        });

        // Trailing block ID sits on the last non-empty line of the item.
        let blockId: string | null = null;
        const textLines = [firstRest, ...contBodyLines];
        for (let k = textLines.length - 1; k >= 0; k--) {
          if (textLines[k]!.trim().length === 0) continue;
          const extracted = extractTrailingBlockId(textLines[k]!);
          if (extracted.blockId) {
            textLines[k] = extracted.text;
            blockId = extracted.blockId;
          }
          break;
        }
        const text = textLines.join('\n').trim();

        const node: MindMapNode = {
          id: `line:${i}`,
          kind: 'list',
          depth: 0,
          startLine: i,
          endLine: j,
          subtreeEndLine: j,
          rawLines: rawItemLines,
          text,
          headingLevel: 0,
          rawIndent,
          indentColumns,
          bullet,
          blockId,
          collapsedByBlockId: blockId !== null,
          parentId: null,
          children: [],
        };

        while (listStack.length > 0 && listStack[listStack.length - 1]!.indentColumns >= indentColumns) {
          listStack.pop();
        }

        if (listStack.length > 0) {
          const parent = listStack[listStack.length - 1]!;
          node.parentId = parent.id;
          parent.children.push(node);
        } else if (headingStack.length > 0) {
          const parent = headingStack[headingStack.length - 1]!;
          node.parentId = parent.id;
          parent.children.push(node);
        } else {
          topLevelNodes.push(node);
        }

        listStack.push(node);
        allRealNodes.push(node);
        i = j;
        continue;
      }
    }

    // Other non-tree lines (paragraphs, horizontal rules, blockquotes): skip without mutating.
    i++;
  }

  const style = detectStyle(lines, allRealNodes, eol);

  if (topLevelNodes.length === 0) {
    return {
      pluginValue: fm.pluginValue,
      mode: fm.mode,
      displayMode: fm.displayMode,
      frontmatterEndLine: fm.endLine,
      hasTree: false,
      unparseableBody: hasNonBlankBody,
      nodeCount: 0,
      style,
      root: null,
      nodesById: {},
    };
  }

  let root: MindMapNode;
  if (topLevelNodes.length === 1) {
    root = topLevelNodes[0]!;
  } else {
    root = {
      id: 'virtual-root',
      kind: 'virtual',
      depth: 0,
      startLine: -1,
      endLine: -1,
      subtreeEndLine: -1,
      rawLines: [],
      text: options.fallbackTitle?.trim() || 'Mind Map',
      headingLevel: 0,
      rawIndent: '',
      indentColumns: -1,
      bullet: '',
      blockId: null,
      collapsedByBlockId: false,
      parentId: null,
      children: topLevelNodes,
    };
  }

  const nodesById: Record<string, MindMapNode> = {};
  finalizeSubtreeBoundsAndDepths(root, 0, nodesById);

  return {
    pluginValue: fm.pluginValue,
    mode: fm.mode,
    displayMode: fm.displayMode,
    frontmatterEndLine: fm.endLine,
    hasTree: true,
    unparseableBody: false,
    nodeCount: allRealNodes.length,
    style,
    root,
    nodesById,
  };
}

// ---- Tree Navigation & Conflict-Safe Lookup Helpers -------------------------

/** Returns the ancestor text path from root down to `nodeId` (inclusive). */
export function getMindMapNodeTextPath(parsed: ParsedMindMap, nodeId: string): string[] {
  const path: string[] = [];
  let cur: MindMapNode | undefined = parsed.nodesById[nodeId];
  while (cur) {
    if (cur.kind !== 'virtual') {
      path.push(cur.text);
    }
    cur = cur.parentId ? parsed.nodesById[cur.parentId] : undefined;
  }
  path.reverse();
  return path;
}

/**
 * Unambiguously locates a node in freshly reloaded Markdown by its ancestor
 * text path and exact raw lines (used for 409 conflict-safe re-application).
 * Returns `null` when zero or multiple nodes match.
 */
export function findMindMapNodeBySignature(
  markdown: string,
  textPath: readonly string[],
  rawLines: readonly string[],
): MindMapNode | null {
  const parsed = parseMindMap(markdown);
  if (!parsed.root) return null;
  const targetSig = rawLines.join('\n');
  const targetPath = textPath.join('\u0000');

  const matches: MindMapNode[] = [];
  for (const node of Object.values(parsed.nodesById)) {
    if (node.kind === 'virtual') continue;
    if (node.rawLines.join('\n') !== targetSig) continue;
    if (getMindMapNodeTextPath(parsed, node.id).join('\u0000') !== targetPath) continue;
    matches.push(node);
  }
  return matches.length === 1 ? matches[0]! : null;
}

/** Returns true when `candidateId` is equal to `ancestorId` or nested inside it. */
export function isMindMapDescendant(
  parsed: ParsedMindMap,
  ancestorId: string,
  candidateId: string,
): boolean {
  let cur: MindMapNode | undefined = parsed.nodesById[candidateId];
  while (cur) {
    if (cur.id === ancestorId) return true;
    cur = cur.parentId ? parsed.nodesById[cur.parentId] : undefined;
  }
  return false;
}

// ---- Minimal-Splice Node Formatting Helpers ---------------------------------

interface NodeFormatSpec {
  kind: 'heading' | 'list';
  headingLevel: number;
  rawIndent: string;
  bullet: string;
}

function formatSpecFromNode(node: MindMapNode): NodeFormatSpec {
  if (node.kind === 'heading') {
    return {
      kind: 'heading',
      headingLevel: node.headingLevel,
      rawIndent: '',
      bullet: '',
    };
  }
  return {
    kind: 'list',
    headingLevel: 0,
    rawIndent: node.rawIndent,
    bullet: node.bullet,
  };
}

function childFormatSpecFor(parent: MindMapNode, style: MindMapStyle): NodeFormatSpec {
  // Match existing children first so we preserve the author's exact style in this branch.
  if (parent.children.length > 0) {
    const sample = parent.children[parent.children.length - 1]!;
    if (sample.kind === 'heading') {
      return {
        kind: 'heading',
        headingLevel: sample.headingLevel,
        rawIndent: '',
        bullet: '',
      };
    }
    if (sample.kind === 'list') {
      return {
        kind: 'list',
        headingLevel: 0,
        rawIndent: sample.rawIndent,
        bullet: nextSiblingBullet(sample.bullet),
      };
    }
  }

  if (parent.kind === 'virtual') {
    if (style.headingCutoff >= 1) {
      return { kind: 'heading', headingLevel: 1, rawIndent: '', bullet: '' };
    }
    return { kind: 'list', headingLevel: 0, rawIndent: '', bullet: style.listBullet };
  }

  if (parent.kind === 'heading') {
    if (parent.headingLevel < style.headingCutoff && parent.headingLevel < 6) {
      return {
        kind: 'heading',
        headingLevel: parent.headingLevel + 1,
        rawIndent: '',
        bullet: '',
      };
    }
    return {
      kind: 'list',
      headingLevel: 0,
      rawIndent: '',
      bullet: style.listBullet,
    };
  }

  return {
    kind: 'list',
    headingLevel: 0,
    rawIndent: parent.rawIndent + style.indentUnit,
    bullet: parent.bullet === '-' || parent.bullet === '*' || parent.bullet === '+' ? parent.bullet : style.listBullet,
  };
}

function nextSiblingBullet(bullet: string): string {
  const ordered = /^(\d+)([.)])$/.exec(bullet);
  if (ordered?.[1] && ordered[2]) {
    return `${Number(ordered[1]) + 1}${ordered[2]}`;
  }
  return bullet || '-';
}

function formatSpecEquals(a: NodeFormatSpec, b: NodeFormatSpec): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'heading') return a.headingLevel === b.headingLevel;
  return a.rawIndent === b.rawIndent;
}

function formatNodeLines(
  spec: NodeFormatSpec,
  text: string,
  blockId: string | null,
  style: MindMapStyle,
): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  const suffix = blockId ? ` ^${blockId}` : '';

  if (spec.kind === 'heading') {
    // Headings are single-line in ATX Markdown; collapse embedded newlines cleanly.
    const single = normalized
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .join(' ');
    const prefix = `${'#'.repeat(Math.min(6, Math.max(1, spec.headingLevel)))} `;
    return [`${prefix}${single}${suffix}`.trimEnd()];
  }

  const parts = normalized.split('\n');
  const first = parts[0] ?? '';
  if (parts.length === 1) {
    return [`${spec.rawIndent}${spec.bullet} ${first}${suffix}`.trimEnd()];
  }

  const out: string[] = [`${spec.rawIndent}${spec.bullet} ${first}`.trimEnd()];
  const contIndent = spec.rawIndent + (style.indentUnit === '\t' ? '\t' : '  ');
  for (let idx = 1; idx < parts.length; idx++) {
    const isLast = idx === parts.length - 1;
    const part = parts[idx]!;
    if (part.trim().length === 0) {
      out.push(isLast && suffix ? `${contIndent}${suffix.trimStart()}` : '');
    } else {
      out.push(`${contIndent}${part}${isLast ? suffix : ''}`.trimEnd());
    }
  }
  return out;
}

function ensurePrevLineHasEol(lines: SourceLine[], insertAt: number, eol: '\n' | '\r\n'): void {
  if (insertAt > 0 && lines[insertAt - 1]!.eol === '') {
    lines[insertAt - 1] = { text: lines[insertAt - 1]!.text, eol };
  }
}

function relevelNodeSubtree(
  node: MindMapNode,
  targetSpec: NodeFormatSpec,
  sourceLines: readonly SourceLine[],
  style: MindMapStyle,
): SourceLine[] {
  const currentSpec = formatSpecFromNode(node);
  // Verbatim fast-path: if the node is already at the exact target kind & level/indent,
  // move every single line in its subtree byte-for-byte without touching a character!
  if (formatSpecEquals(currentSpec, targetSpec)) {
    return sourceLines.slice(node.startLine, node.subtreeEndLine).map((l) => ({
      text: l.text,
      eol: l.eol || style.eol,
    }));
  }

  // Otherwise rewrite ONLY the node's own prefix/indent lines, preserving any
  // interstitial lines and recursively re-leveling its children.
  const out: SourceLine[] = [];
  const formattedOwn = formatNodeLines(targetSpec, node.text, node.blockId, style);
  for (const text of formattedOwn) {
    out.push({ text, eol: style.eol });
  }

  // Build a virtual parent proxy with `targetSpec` so children compute their
  // proper relative heading/list level under the new parent spec.
  const nextChildSpec: NodeFormatSpec =
    targetSpec.kind === 'heading'
      ? targetSpec.headingLevel < style.headingCutoff && targetSpec.headingLevel < 6
        ? {
            kind: 'heading',
            headingLevel: targetSpec.headingLevel + 1,
            rawIndent: '',
            bullet: '',
          }
        : {
            kind: 'list',
            headingLevel: 0,
            rawIndent: '',
            bullet: style.listBullet,
          }
      : {
          kind: 'list',
          headingLevel: 0,
          rawIndent: targetSpec.rawIndent + style.indentUnit,
          bullet:
            targetSpec.bullet === '-' || targetSpec.bullet === '*' || targetSpec.bullet === '+'
              ? targetSpec.bullet
              : style.listBullet,
        };

  let cursor = node.endLine;
  for (const child of node.children) {
    // Preserve any blank/interstitial lines between this node and its child.
    while (cursor < child.startLine) {
      const inter = sourceLines[cursor]!;
      // Avoid carrying a blank line immediately before a list item that used to be a heading.
      if (!(inter.text.trim().length === 0 && child.kind === 'heading' && nextChildSpec.kind === 'list')) {
        out.push({ text: inter.text, eol: inter.eol || style.eol });
      }
      cursor++;
    }
    // If child is a list item and stays a list item, preserve its original bullet if unordered.
    const effectiveChildSpec: NodeFormatSpec =
      nextChildSpec.kind === 'list' && child.kind === 'list'
        ? { ...nextChildSpec, bullet: child.bullet }
        : nextChildSpec;
    out.push(...relevelNodeSubtree(child, effectiveChildSpec, sourceLines, style));
    cursor = child.subtreeEndLine;
  }

  return out;
}

// ---- Minimal-Splice Edit Operations -----------------------------------------

/**
 * Renames a mind map node inline by splicing ONLY that node's own line(s).
 * Preserves heading level, list indentation/bullet, trailing ` ^block-id`,
 * untouched siblings/descendants, frontmatter, and EOLs byte-for-byte.
 */
export function spliceMindMapRenameNode(
  markdown: string,
  nodeId: string,
  newText: string,
): MindMapSpliceResult {
  const parsed = parseMindMap(markdown);
  const node = parsed.nodesById[nodeId];
  if (!node || node.kind === 'virtual') {
    return { content: markdown, changed: false };
  }

  const trimmed = newText.trim();
  if (!trimmed || trimmed === node.text) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  const eol = parsed.style.eol;
  const spec = formatSpecFromNode(node);
  const replacementTexts = formatNodeLines(spec, trimmed, node.blockId, parsed.style);

  // Preserve the exact trailing EOL of the last replaced line (e.g. `''` at EOF without newline).
  const lastOrigEol = lines[node.endLine - 1]?.eol ?? eol;
  const replacementLines: SourceLine[] = replacementTexts.map((text, idx) => ({
    text,
    eol: idx === replacementTexts.length - 1 ? lastOrigEol : eol,
  }));

  const out = [...lines];
  out.splice(node.startLine, node.endLine - node.startLine, ...replacementLines);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown, targetStartLine: node.startLine };
}

/**
 * Adds a sibling immediately after `nodeId`'s subtree (`Enter`), matching the
 * node's heading level or list indentation & marker.
 */
export function spliceMindMapAddSibling(
  markdown: string,
  nodeId: string,
  text = 'New node',
): MindMapSpliceResult {
  const parsed = parseMindMap(markdown);
  const node = parsed.nodesById[nodeId];
  if (!node || node.kind === 'virtual') {
    return { content: markdown, changed: false };
  }
  // Cannot add a sibling to a single top-level root heading (Enter on root is a no-op
  // or users press Tab to add a child; if root is under virtual-root, siblings ARE allowed).
  if (node.parentId === null) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  const eol = parsed.style.eol;
  const spec: NodeFormatSpec =
    node.kind === 'heading'
      ? { kind: 'heading', headingLevel: node.headingLevel, rawIndent: '', bullet: '' }
      : {
          kind: 'list',
          headingLevel: 0,
          rawIndent: node.rawIndent,
          bullet: nextSiblingBullet(node.bullet),
        };

  const formatted = formatNodeLines(spec, text.trim() || 'New node', null, parsed.style);
  const insertAt = node.subtreeEndLine;

  const out = [...lines];
  ensurePrevLineHasEol(out, insertAt, eol);

  const toInsert: SourceLine[] = [];
  if (
    spec.kind === 'heading' &&
    parsed.style.blankLineBeforeHeading &&
    insertAt > 0 &&
    out[insertAt - 1]!.text.trim().length > 0
  ) {
    toInsert.push({ text: '', eol });
  }
  const targetStartLine = insertAt + toInsert.length;
  for (const lineText of formatted) {
    toInsert.push({ text: lineText, eol });
  }

  out.splice(insertAt, 0, ...toInsert);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown, targetStartLine };
}

/**
 * Adds a child at the end of `parentNodeId`'s children (`Tab`), following the
 * branch's existing child style or Enhancing Mindmap's heading/list conventions.
 */
export function spliceMindMapAddChild(
  markdown: string,
  parentNodeId: string,
  text = 'New node',
): MindMapSpliceResult {
  const parsed = parseMindMap(markdown);
  const parent = parsed.nodesById[parentNodeId];
  if (!parent) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  const eol = parsed.style.eol;
  const spec = childFormatSpecFor(parent, parsed.style);
  const formatted = formatNodeLines(spec, text.trim() || 'New node', null, parsed.style);

  let insertAt: number;
  if (parent.kind === 'virtual') {
    const lastTop = parent.children[parent.children.length - 1];
    insertAt = lastTop ? lastTop.subtreeEndLine : lines.length;
  } else {
    insertAt = parent.subtreeEndLine;
  }

  const out = [...lines];
  ensurePrevLineHasEol(out, insertAt, eol);

  const toInsert: SourceLine[] = [];
  if (
    spec.kind === 'heading' &&
    parsed.style.blankLineBeforeHeading &&
    insertAt > 0 &&
    out[insertAt - 1]!.text.trim().length > 0
  ) {
    toInsert.push({ text: '', eol });
  }
  const targetStartLine = insertAt + toInsert.length;
  for (const lineText of formatted) {
    toInsert.push({ text: lineText, eol });
  }

  out.splice(insertAt, 0, ...toInsert);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown, targetStartLine };
}

/**
 * Deletes `nodeId` and its entire subtree (`Delete` / `Backspace`), removing
 * ONLY those lines (plus at most one adjacent redundant blank separator line
 * when deleting a heading section).
 */
export function spliceMindMapDeleteNode(markdown: string, nodeId: string): MindMapSpliceResult {
  const parsed = parseMindMap(markdown);
  const node = parsed.nodesById[nodeId];
  if (!node || node.kind === 'virtual' || node.parentId === null) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  let removeStart = node.startLine;
  const removeEnd = node.subtreeEndLine;

  // When removing a heading section that was preceded by a blank separator line
  // and followed by another blank line (or EOF), also drop the redundant preceding blank line.
  if (
    node.kind === 'heading' &&
    removeStart > (parsed.frontmatterEndLine >= 0 ? parsed.frontmatterEndLine + 1 : 0) &&
    lines[removeStart - 1]!.text.trim().length === 0
  ) {
    const afterIsBlankOrEof = removeEnd >= lines.length || lines[removeEnd]!.text.trim().length === 0;
    if (afterIsBlankOrEof) {
      removeStart -= 1;
    }
  }

  const out = [...lines];
  out.splice(removeStart, removeEnd - removeStart);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

/**
 * Reparents or reorders `sourceNodeId`'s subtree relative to `targetNodeId`
 * (`'inside'`, `'before'`, or `'after'`).
 *
 * Moves ONLY the source subtree's lines (re-leveling headings/indentation on
 * those moved lines only when depth/kind changes) and leaves every other line
 * in the document byte-identical.
 */
export function spliceMindMapMoveNode(
  markdown: string,
  sourceNodeId: string,
  targetNodeId: string,
  position: MindMapMovePosition,
): MindMapSpliceResult {
  const parsed = parseMindMap(markdown);
  const source = parsed.nodesById[sourceNodeId];
  const target = parsed.nodesById[targetNodeId];
  if (!source || !target || source.kind === 'virtual') {
    return { content: markdown, changed: false };
  }
  // Cannot move the sole root node.
  if (source.parentId === null) {
    return { content: markdown, changed: false };
  }
  // Cannot drop onto self or any descendant of source.
  if (isMindMapDescendant(parsed, source.id, target.id)) {
    return { content: markdown, changed: false };
  }
  // Cannot insert before/after the sole root or virtual root.
  if (position !== 'inside' && (target.kind === 'virtual' || target.parentId === null)) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  const eol = parsed.style.eol;

  // Determine destination parent, destination format spec, and raw insertion line index.
  let destParent: MindMapNode;
  let targetSpec: NodeFormatSpec;
  let rawInsertAt: number;

  if (position === 'inside') {
    destParent = target;
    targetSpec = childFormatSpecFor(target, parsed.style);
    if (target.kind === 'virtual') {
      const lastTop = target.children[target.children.length - 1];
      rawInsertAt = lastTop ? lastTop.subtreeEndLine : lines.length;
    } else {
      rawInsertAt = target.subtreeEndLine;
    }
  } else {
    destParent = parsed.nodesById[target.parentId!]!;
    targetSpec = formatSpecFromNode(target);
    rawInsertAt = position === 'before' ? target.startLine : target.subtreeEndLine;
  }

  // Detect no-op moves (moving to the exact same sibling slot under the same parent).
  if (source.parentId === destParent.id && formatSpecEquals(formatSpecFromNode(source), targetSpec)) {
    const siblings = destParent.children;
    const srcIdx = siblings.findIndex((c) => c.id === source.id);
    if (position === 'inside' && srcIdx === siblings.length - 1) {
      return { content: markdown, changed: false };
    }
    if (position === 'before') {
      const tgtIdx = siblings.findIndex((c) => c.id === target.id);
      if (tgtIdx === srcIdx + 1) return { content: markdown, changed: false };
    }
    if (position === 'after') {
      const tgtIdx = siblings.findIndex((c) => c.id === target.id);
      if (tgtIdx === srcIdx - 1) return { content: markdown, changed: false };
    }
  }

  // Compute the moved lines BEFORE mutating `lines`.
  const movedLines = relevelNodeSubtree(source, targetSpec, lines, parsed.style);

  // Remove ONLY `[source.startLine, source.subtreeEndLine)` (plus a redundant
  // preceding blank line only if deleting a heading leaves double blank lines).
  let removeStart = source.startLine;
  const removeEnd = source.subtreeEndLine;
  const fmFloor = parsed.frontmatterEndLine >= 0 ? parsed.frontmatterEndLine + 1 : 0;
  if (
    source.kind === 'heading' &&
    removeStart > fmFloor &&
    lines[removeStart - 1]!.text.trim().length === 0
  ) {
    const afterIsBlankOrEof = removeEnd >= lines.length || lines[removeEnd]!.text.trim().length === 0;
    if (afterIsBlankOrEof) {
      removeStart -= 1;
    }
  }
  const removeCount = removeEnd - removeStart;

  const out = [...lines];
  out.splice(removeStart, removeCount);

  // Adjust insertion line index if insertion occurs after the removed block.
  let insertAt = rawInsertAt;
  if (rawInsertAt >= removeEnd) {
    insertAt = rawInsertAt - removeCount;
  } else if (rawInsertAt > removeStart) {
    insertAt = removeStart;
  }
  insertAt = Math.max(0, Math.min(out.length, insertAt));

  ensurePrevLineHasEol(out, insertAt, eol);

  const prefixBlank: SourceLine[] = [];
  const suffixBlank: SourceLine[] = [];
  if (targetSpec.kind === 'heading' && parsed.style.blankLineBeforeHeading) {
    if (insertAt > fmFloor && out[insertAt - 1]!.text.trim().length > 0) {
      prefixBlank.push({ text: '', eol });
    }
    if (insertAt < out.length && out[insertAt]!.text.trim().length > 0) {
      suffixBlank.push({ text: '', eol });
    }
  }

  const targetStartLine = insertAt + prefixBlank.length;
  out.splice(insertAt, 0, ...prefixBlank, ...movedLines, ...suffixBlank);

  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown, targetStartLine };
}
