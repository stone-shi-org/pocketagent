import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { StateEffect, StateField, type Extension } from '@codemirror/state';
import type { DocFileEntry, VaultIndexNoteItem, VaultTagItem } from '@pocketagent/protocol';
import { fuzzyMatchString, rankQuickSwitcherNotes } from './fuzzy-match.js';
import {
  extractDocHeadings,
  isLineInsideCodeOrFrontmatter,
  isPosInsideInlineCode,
  shortestWikilinkTarget,
} from './cm-helpers.js';
import { baseNameOf, isImagePath, isMarkdownPath, parentDirOf } from './wikilink-resolver.js';

/**
 * PA-194 (Notes 7): CodeMirror 6 autocomplete for Obsidian `[[wikilinks]]`,
 * `![[embeds]]`, `[[#headings]]`, and `#tags` backed by Notes 6's link & tag
 * index (`indexNotes` and `vaultTags`).
 */

export interface NoteAutocompleteData {
  notes: readonly VaultIndexNoteItem[];
  tags: readonly VaultTagItem[];
  entries: readonly DocFileEntry[];
  sourcePath: string | null;
}

export const setAutocompleteDataEffect = StateEffect.define<NoteAutocompleteData>();

export const autocompleteDataField = StateField.define<NoteAutocompleteData>({
  create: () => ({
    notes: [],
    tags: [],
    entries: [],
    sourcePath: null,
  }),
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setAutocompleteDataEffect)) return eff.value;
    }
    return value;
  },
});

const DOC_TAG_RE = /(?:^|[ \t])#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gu;
const HAS_NON_DIGIT = /[^\d]/;

function extractLocalDocTags(
  text: string,
  excludeSpan?: { from: number; to: number },
): string[] {
  const found = new Set<string>();
  let m: RegExpExecArray | null;
  DOC_TAG_RE.lastIndex = 0;
  while ((m = DOC_TAG_RE.exec(text)) !== null) {
    const tag = m[1];
    if (!tag || !HAS_NON_DIGIT.test(tag)) continue;
    const hashIdx = m.index + m[0].indexOf('#');
    const tagEnd = hashIdx + 1 + tag.length;
    if (excludeSpan && hashIdx < excludeSpan.to && tagEnd > excludeSpan.from) {
      continue;
    }
    found.add(tag.toLowerCase());
  }
  return Array.from(found);
}

/**
 * Completion source for `[[` wikilinks, `![[` embeds, and `[[#` same-note headings.
 * Exported directly so unit tests can drive it against real `EditorState` instances.
 */
export function wikilinkCompletionSource(context: CompletionContext): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  if (isLineInsideCodeOrFrontmatter(context.state.doc, line.number)) return null;

  const beforeCursor = line.text.slice(0, context.pos - line.from);
  if (isPosInsideInlineCode(line.text, context.pos - line.from)) return null;

  // Find the last unclosed `[[` on this line before the cursor.
  const openIdx = beforeCursor.lastIndexOf('[[');
  if (openIdx === -1) return null;
  const tail = beforeCursor.slice(openIdx + 2);
  if (tail.includes(']') || tail.includes('[')) return null;

  const isEmbed = openIdx > 0 && beforeCursor[openIdx - 1] === '!';
  const from = line.from + openIdx + 2;
  const afterCursor = line.text.slice(context.pos - line.from);
  const hasClosingBrackets = afterCursor.startsWith(']]');
  const suffix = hasClosingBrackets ? '' : ']]';
  const replaceTo = hasClosingBrackets ? context.pos + 2 : context.pos;
  const data = context.state.field(autocompleteDataField, false);
  if (!data) return null;

  // Same-note heading completion: `[[#...`
  if (tail.startsWith('#')) {
    const headingQuery = tail.slice(1).trim().toLowerCase();
    const headings = extractDocHeadings(context.state.doc);
    const options: Completion[] = [];
    for (const h of headings) {
      if (headingQuery && !h.text.toLowerCase().includes(headingQuery)) continue;
      options.push({
        label: `#${h.text}`,
        detail: `H${h.level}`,
        type: 'keyword',
        apply(view, _completion, applyFrom, applyTo) {
          const insert = `#${h.text}${suffix}`;
          const endPos = applyFrom + insert.length + (hasClosingBrackets ? 2 : 0);
          view.dispatch({
            changes: { from: applyFrom, to: Math.max(applyTo, replaceTo), insert: `#${h.text}]]` },
            selection: { anchor: endPos },
            userEvent: 'input.complete',
          });
        },
      });
    }
    if (options.length === 0) return null;
    return {
      from,
      to: context.pos,
      options,
      filter: false,
    };
  }

  // Strip any alias portion after `|` so completion doesn't fire while typing an alias.
  if (tail.includes('|')) return null;

  const query = tail.trim();
  const options: Completion[] = [];

  // Rank vault notes using Notes 6's fuzzy matcher over titles, aliases, and paths.
  const rankedNotes = rankQuickSwitcherNotes(data.notes, query, [], 30);
  for (const hit of rankedNotes) {
    const target = shortestWikilinkTarget(hit.note.path, data.notes);
    const folder = parentDirOf(hit.note.path);
    const insertCore =
      hit.matchedAlias && hit.matchedField === 'alias'
        ? `${target}|${hit.matchedAlias}`
        : target;
    const detailParts: string[] = [];
    if (hit.matchedAlias && hit.matchedField === 'alias') {
      detailParts.push(`alias: ${hit.matchedAlias}`);
    }
    if (folder) detailParts.push(folder);

    options.push({
      label: hit.note.title,
      detail: detailParts.join(' · ') || undefined,
      type: 'text',
      apply(view, _completion, applyFrom, applyTo) {
        const insert = `${insertCore}]]`;
        view.dispatch({
          changes: { from: applyFrom, to: Math.max(applyTo, replaceTo), insert },
          selection: { anchor: applyFrom + insert.length },
          userEvent: 'input.complete',
        });
      },
    });
  }

  // For `![[` embeds, also suggest images and non-markdown vault files.
  if (isEmbed) {
    const seenPaths = new Set(rankedNotes.map((r) => r.note.path));
    const nonMdFiles = data.entries.filter((e) => !e.isDir && !isMarkdownPath(e.path) && !seenPaths.has(e.path));
    const scoredFiles: Array<{ entry: DocFileEntry; score: number }> = [];
    for (const entry of nonMdFiles) {
      const name = baseNameOf(entry.path);
      if (!query) {
        scoredFiles.push({ entry, score: isImagePath(entry.path) ? 2 : 1 });
        continue;
      }
      const mName = fuzzyMatchString(query, name);
      const mPath = fuzzyMatchString(query, entry.path);
      const best = mName && mPath ? Math.max(mName.score, mPath.score) : (mName?.score ?? mPath?.score ?? null);
      if (best !== null) {
        scoredFiles.push({ entry, score: best + (isImagePath(entry.path) ? 20 : 0) });
      }
    }
    scoredFiles.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));

    // Check basename uniqueness for attachments too.
    const baseCounts = new Map<string, number>();
    for (const e of data.entries) {
      if (e.isDir) continue;
      const b = baseNameOf(e.path).toLowerCase();
      baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
    }

    for (const { entry } of scoredFiles.slice(0, 15)) {
      const name = baseNameOf(entry.path);
      const target = (baseCounts.get(name.toLowerCase()) ?? 0) <= 1 ? name : entry.path;
      const folder = parentDirOf(entry.path);
      options.push({
        label: name,
        detail: folder ? `${isImagePath(entry.path) ? 'image' : 'file'} · ${folder}` : isImagePath(entry.path) ? 'image' : 'file',
        type: 'variable',
        apply(view, _completion, applyFrom, applyTo) {
          const insert = `${target}]]`;
          view.dispatch({
            changes: { from: applyFrom, to: Math.max(applyTo, replaceTo), insert },
            selection: { anchor: applyFrom + insert.length },
            userEvent: 'input.complete',
          });
        },
      });
    }
  }

  if (options.length === 0) return null;
  return {
    from,
    to: context.pos,
    options,
    filter: false,
  };
}

/**
 * Completion source for `#tag` / `#nested/tag` backed by Notes 6's vault tags
 * plus any tags already present in the open buffer.
 */
export function tagCompletionSource(context: CompletionContext): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  if (isLineInsideCodeOrFrontmatter(context.state.doc, line.number)) return null;

  const offsetInLine = context.pos - line.from;
  if (isPosInsideInlineCode(line.text, offsetInLine)) return null;

  const beforeCursor = line.text.slice(0, offsetInLine);
  // Do not trigger inside an unclosed wikilink (e.g. `[[Note#Heading`).
  const lastOpenLink = beforeCursor.lastIndexOf('[[');
  if (lastOpenLink !== -1 && !beforeCursor.slice(lastOpenLink + 2).includes(']]')) {
    return null;
  }

  // Match `#` at start of line or after horizontal whitespace, followed by tag chars.
  // Excludes `##` ATX headings because `#` is not in the character class.
  const match = /(^|[ \t])#([\p{L}\p{N}_/-]*)$/u.exec(beforeCursor);
  if (!match) return null;

  const leading = match[1] ?? '';
  const queryRaw = match[2] ?? '';
  // Don't fire immediately on a bare `#` at column 0 unless the user typed a char
  // or invoked explicit completion (so typing `# Heading` doesn't flash a tag menu).
  if (leading === '' && beforeCursor === '#' && !context.explicit) {
    return null;
  }

  const hashFrom = line.from + offsetInLine - queryRaw.length - 1;
  const queryLower = queryRaw.toLowerCase();
  const data = context.state.field(autocompleteDataField, false);
  const tagMap = new Map<string, number>();

  if (data) {
    for (const item of data.tags) {
      tagMap.set(item.tag.toLowerCase(), item.count);
    }
  }
  // Exclude the partial `#tag` currently under the cursor so typing `#des`
  // doesn't autocomplete to `#des` over `#design`.
  const docLf = context.state.doc.sliceString(0, context.state.doc.length, '\n');
  for (const localTag of extractLocalDocTags(docLf, { from: hashFrom, to: context.pos })) {
    if (!tagMap.has(localTag)) {
      tagMap.set(localTag, 1);
    }
  }

  const scored: Array<{ tag: string; count: number; score: number }> = [];
  for (const [tag, count] of tagMap.entries()) {
    if (!queryLower) {
      scored.push({ tag, count, score: count });
      continue;
    }
    if (tag === queryLower) {
      scored.push({ tag, count, score: 10_000 + count });
    } else if (tag.startsWith(queryLower)) {
      scored.push({ tag, count, score: 5_000 + count });
    } else {
      const fm = fuzzyMatchString(queryLower, tag);
      if (fm) {
        scored.push({ tag, count, score: fm.score });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag));
  if (scored.length === 0) return null;

  const options: Completion[] = scored.slice(0, 30).map((item) => ({
    label: `#${item.tag}`,
    detail: item.count === 1 ? '1 note' : `${item.count} notes`,
    type: 'keyword',
    apply: `#${item.tag}`,
  }));

  return {
    from: hashFrom,
    to: context.pos,
    options,
    filter: false,
  };
}

export function noteAutocompleteExtension(initialData: NoteAutocompleteData): Extension {
  return [
    autocompleteDataField.init(() => initialData),
    autocompletion({
      override: [wikilinkCompletionSource, tagCompletionSource],
      activateOnTyping: true,
      maxRenderedOptions: 25,
      icons: false,
    }),
  ];
}
