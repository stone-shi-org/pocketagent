import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createNewMindMapMarkdown,
  detectMindMapFrontmatterMode,
  findMindMapNodeBySignature,
  getMindMapNodeTextPath,
  isMindMapDescendant,
  MINDMAP_FENCE_LANGUAGES,
  MINDMAP_FRONTMATTER_KEY,
  parseMindMap,
  spliceMindMapAddChild,
  spliceMindMapAddSibling,
  spliceMindMapDeleteNode,
  spliceMindMapMoveNode,
  spliceMindMapRenameNode,
} from '@pocketagent/protocol';

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mindmap');

function loadFixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), 'utf8');
}

describe('PA-208: Enhancing Mindmap v0.2.5 & Markmind v3.7.5 parser + minimal splicer', () => {
  it('parses Enhancing Mindmap v0.2.5 basic fixture with headings, nested tab lists, multiline items, and collapsed block IDs', () => {
    const raw = loadFixture('enhancing-mindmap-v0-2-5-basic.md');
    expect(detectMindMapFrontmatterMode(raw)).toBe('basic');

    const parsed = parseMindMap(raw);
    expect(parsed.mode).toBe('basic');
    expect(parsed.pluginValue).toBe('basic');
    expect(parsed.hasTree).toBe(true);
    expect(parsed.unparseableBody).toBe(false);
    expect(parsed.style.headingCutoff).toBe(2);
    expect(parsed.style.listBullet).toBe('-');
    expect(parsed.style.indentUnit).toBe('\t');
    expect(parsed.style.blankLineBeforeHeading).toBe(true);

    expect(parsed.root?.kind).toBe('heading');
    expect(parsed.root?.text).toBe('PocketAgent Notes v2');
    expect(parsed.root?.children.map((c) => c.text)).toEqual([
      'Links & References',
      'Features',
      'Unplanned Notes',
    ]);

    const features = parsed.root!.children[1]!;
    expect(features.blockId).toBe('feat-7a9c');
    expect(features.collapsedByBlockId).toBe(true);
    expect(features.children).toHaveLength(3);
    expect(features.children[1]!.text).toBe('Editing workflow');
    expect(features.children[1]!.children.map((c) => c.text)).toEqual([
      'Rename inline',
      'Add sibling (`Enter`)',
      'Add child (`Tab`)',
    ]);
    expect(features.children[1]!.children[2]!.children[0]!.text).toBe('Deep nested detail');
    expect(features.children[2]!.text).toBe('Multiline note\nsecond line preserved');
    expect(features.children[2]!.rawLines).toHaveLength(2);
  });

  it('parses Markmind v3.7.5 basic+outline fixture and detects level-3 headings, `*` bullets, and 2-space indent', () => {
    const raw = loadFixture('markmind-v3-7-5-basic-outline.md');
    const parsed = parseMindMap(raw);

    expect(parsed.mode).toBe('basic');
    expect(parsed.displayMode).toBe('outline');
    expect(parsed.hasTree).toBe(true);
    expect(parsed.style.headingCutoff).toBe(3);
    expect(parsed.style.listBullet).toBe('*');
    expect(parsed.style.indentUnit).toBe('  ');

    expect(parsed.root?.text).toBe('Quarterly Plan');
    const eng = parsed.root!.children[0]!;
    expect(eng.text).toBe('Engineering');
    expect(eng.children.map((c) => c.text)).toEqual(['Frontend', 'Backend']);
    expect(eng.children[0]!.children[0]!.children.map((c) => c.text)).toEqual([
      'Tokens',
      'Components',
    ]);
  });

  it('classifies Markmind v3.7.5 rich fixture as non-Markdown rich mode so the UI falls back to Markdown with a note', () => {
    const raw = loadFixture('markmind-v3-7-5-rich.md');
    expect(detectMindMapFrontmatterMode(raw)).toBe('rich');

    const parsed = parseMindMap(raw);
    expect(parsed.mode).toBe('rich');
    expect(parsed.hasTree).toBe(false);
    expect(parsed.root).toBeNull();
  });

  it('parses fenced mindmap/markmap blocks without frontmatter, using virtual root when multiple top-level items exist', () => {
    expect(MINDMAP_FENCE_LANGUAGES).toEqual(['mindmap', 'markmap']);
    const blockSource = [
      '- Frontend',
      '  - React',
      '  - CSS',
      '- Backend',
      '  - Fastify',
    ].join('\n');

    const parsed = parseMindMap(blockSource, { ignoreFrontmatter: true, fallbackTitle: 'Stack' });
    expect(parsed.mode).toBeNull();
    expect(parsed.hasTree).toBe(true);
    expect(parsed.root?.kind).toBe('virtual');
    expect(parsed.root?.text).toBe('Stack');
    expect(parsed.root?.children.map((c) => c.text)).toEqual(['Frontend', 'Backend']);
    expect(parsed.root?.children[0]!.children.map((c) => c.text)).toEqual(['React', 'CSS']);
  });

  it('marks plain prose without headings or lists as unparseableBody for fallback to plain Markdown', () => {
    const raw = '---\nmindmap-plugin: basic\n---\n\nJust a regular paragraph without headings or list items.\n';
    const parsed = parseMindMap(raw);
    expect(parsed.mode).toBe('basic');
    expect(parsed.hasTree).toBe(false);
    expect(parsed.unparseableBody).toBe(true);
    expect(parsed.root).toBeNull();
  });

  it('open/close with no edits is byte-identical (including CRLF and no-op splices)', () => {
    const raw = loadFixture('enhancing-mindmap-v0-2-5-basic.md');
    const crlf = raw.replace(/\n/g, '\r\n');
    const parsed = parseMindMap(crlf);
    const feat = parsed.root!.children[1]!;

    // No-op rename with identical text returns exact original string
    const noopRename = spliceMindMapRenameNode(crlf, feat.id, feat.text);
    expect(noopRename.changed).toBe(false);
    expect(noopRename.content).toBe(crlf);

    // No-op move onto self or descendant returns exact original string
    const noopSelf = spliceMindMapMoveNode(crlf, feat.id, feat.id, 'inside');
    expect(noopSelf.changed).toBe(false);
    expect(noopSelf.content).toBe(crlf);

    const noopDesc = spliceMindMapMoveNode(crlf, feat.id, feat.children[1]!.id, 'inside');
    expect(noopDesc.changed).toBe(false);
    expect(noopDesc.content).toBe(crlf);
  });

  it('renames a node inline by splicing ONLY that line while preserving heading level, indent, block ID, and all other bytes', () => {
    const raw = loadFixture('enhancing-mindmap-v0-2-5-basic.md');
    const parsed = parseMindMap(raw);
    const features = parsed.root!.children[1]!;

    const renamed = spliceMindMapRenameNode(raw, features.id, 'Core Features');
    expect(renamed.changed).toBe(true);

    const origLines = raw.split('\n');
    const nextLines = renamed.content.split('\n');
    expect(nextLines).toHaveLength(origLines.length);

    let diffCount = 0;
    for (let i = 0; i < origLines.length; i++) {
      if (origLines[i] !== nextLines[i]) {
        diffCount++;
        expect(i).toBe(features.startLine);
        expect(nextLines[i]).toBe('## Core Features ^feat-7a9c');
      }
    }
    expect(diffCount).toBe(1);
  });

  it('adds a sibling (Enter) and child (Tab) matching the file style (headings, tab/space indent, bullet marker)', () => {
    const raw = loadFixture('enhancing-mindmap-v0-2-5-basic.md');
    const parsed = parseMindMap(raw);
    const editingWorkflow = parsed.root!.children[1]!.children[1]!;

    // Enter on `- Editing workflow` inserts sibling right AFTER its entire nested subtree
    const withSibling = spliceMindMapAddSibling(raw, editingWorkflow.id, 'Keyboard nav');
    expect(withSibling.changed).toBe(true);
    const reparsed = parseMindMap(withSibling.content);
    const featuresChildren = reparsed.root!.children[1]!.children.map((c) => c.text);
    expect(featuresChildren).toEqual([
      '**Inline** ~~text~~ *styles* and `code`',
      'Editing workflow',
      'Keyboard nav',
      'Multiline note\nsecond line preserved',
    ]);
    // Untouched frontmatter and other sections remain identical
    expect(withSibling.content.startsWith(raw.slice(0, raw.indexOf('## Unplanned Notes') - 30))).toBe(false);
    expect(withSibling.content.endsWith('## Unplanned Notes\n- Keep untouched bytes\n')).toBe(true);

    // Tab on `## Unplanned Notes` (headingCutoff=2) adds `- New child`
    const unplanned = reparsed.root!.children[2]!;
    const withChild = spliceMindMapAddChild(withSibling.content, unplanned.id, 'Added under heading');
    expect(withChild.changed).toBe(true);
    expect(withChild.content.endsWith('## Unplanned Notes\n- Keep untouched bytes\n- Added under heading\n')).toBe(true);

    // Tab on nested list item in Markmind `*` + 2-space file uses `*` and 2-space indent
    const mmRaw = loadFixture('markmind-v3-7-5-basic-outline.md');
    const mmParsed = parseMindMap(mmRaw);
    const tokensNode = mmParsed.root!.children[0]!.children[0]!.children[0]!.children[0]!;
    const mmChild = spliceMindMapAddChild(mmRaw, tokensNode.id, 'Colors');
    expect(mmChild.changed).toBe(true);
    expect(mmChild.content).toContain('  * Tokens\n    * Colors\n  * Components\n');
  });

  it('deletes a node and its subtree removing only those lines', () => {
    const raw = loadFixture('enhancing-mindmap-v0-2-5-basic.md');
    const parsed = parseMindMap(raw);
    const editingWorkflow = parsed.root!.children[1]!.children[1]!;

    const deleted = spliceMindMapDeleteNode(raw, editingWorkflow.id);
    expect(deleted.changed).toBe(true);

    const origLines = raw.split('\n');
    const nextLines = deleted.content.split('\n');
    const removedCount = editingWorkflow.subtreeEndLine - editingWorkflow.startLine;
    expect(nextLines).toHaveLength(origLines.length - removedCount);
    expect(deleted.content).not.toContain('Editing workflow');
    expect(deleted.content).not.toContain('Deep nested detail');
    expect(deleted.content).toContain('Multiline note\n  second line preserved');
    expect(deleted.content).toContain('## Unplanned Notes\n- Keep untouched bytes');
  });

  it('reparenting a list subtree moves ONLY those lines and adjusts indentation proportionally', () => {
    const doc = [
      '---',
      'mindmap-plugin: basic',
      'custom-key: keep-me-exact',
      '---',
      '',
      '# Project',
      '',
      '## Frontend',
      '- Layout',
      '\t- Header',
      '\t\t- Logo',
      '\t- Sidebar',
      '- Theme',
      '',
      '## Backend',
      '- API',
      '',
    ].join('\n');

    const parsed = parseMindMap(doc);
    const layout = parsed.root!.children[0]!.children[0]!;
    const api = parsed.root!.children[1]!.children[0]!;

    const moved = spliceMindMapMoveNode(doc, layout.id, api.id, 'inside');
    expect(moved.changed).toBe(true);

    const expected = [
      '---',
      'mindmap-plugin: basic',
      'custom-key: keep-me-exact',
      '---',
      '',
      '# Project',
      '',
      '## Frontend',
      '- Theme',
      '',
      '## Backend',
      '- API',
      '\t- Layout',
      '\t\t- Header',
      '\t\t\t- Logo',
      '\t\t- Sidebar',
      '',
    ].join('\n');

    expect(moved.content).toBe(expected);
  });

  it('reordering siblings moves the exact subtree lines verbatim without reformatting', () => {
    const doc = [
      '---',
      'mindmap-plugin: basic',
      '---',
      '',
      '# Project',
      '',
      '## Frontend',
      '- Layout ^keep-id',
      '\t- Header',
      '- Theme',
      '',
    ].join('\n');

    const parsed = parseMindMap(doc);
    const layout = parsed.root!.children[0]!.children[0]!;
    const theme = parsed.root!.children[0]!.children[1]!;

    const reordered = spliceMindMapMoveNode(doc, layout.id, theme.id, 'after');
    expect(reordered.changed).toBe(true);
    expect(reordered.content).toBe([
      '---',
      'mindmap-plugin: basic',
      '---',
      '',
      '# Project',
      '',
      '## Frontend',
      '- Theme',
      '- Layout ^keep-id',
      '\t- Header',
      '',
    ].join('\n'));
  });

  it('reparents a heading subtree under another heading (converting to list) and back under root (restoring heading)', () => {
    const doc = [
      '---',
      'mindmap-plugin: basic',
      '---',
      '',
      '# Root',
      '',
      '## Alpha',
      '- Item 1',
      '\t- Sub 1',
      '',
      '## Beta',
      '- Item 2',
      '',
    ].join('\n');

    const p1 = parseMindMap(doc);
    const alpha = p1.root!.children[0]!;
    const beta = p1.root!.children[1]!;

    // Move `## Alpha` inside `## Beta` -> becomes `- Alpha`, children shift by one tab
    const underBeta = spliceMindMapMoveNode(doc, alpha.id, beta.id, 'inside');
    expect(underBeta.changed).toBe(true);
    expect(underBeta.content).toBe([
      '---',
      'mindmap-plugin: basic',
      '---',
      '',
      '# Root',
      '',
      '## Beta',
      '- Item 2',
      '- Alpha',
      '\t- Item 1',
      '\t\t- Sub 1',
      '',
    ].join('\n'));

    // Move `- Alpha` back inside `# Root` -> promoted back to `## Alpha`, children unindented!
    const p2 = parseMindMap(underBeta.content);
    const alphaUnderBeta = p2.root!.children[0]!.children[1]!;
    const backUnderRoot = spliceMindMapMoveNode(underBeta.content, alphaUnderBeta.id, p2.root!.id, 'inside');
    expect(backUnderRoot.changed).toBe(true);
    expect(backUnderRoot.content).toBe([
      '---',
      'mindmap-plugin: basic',
      '---',
      '',
      '# Root',
      '',
      '## Beta',
      '- Item 2',
      '',
      '## Alpha',
      '- Item 1',
      '\t- Sub 1',
      '',
    ].join('\n'));
  });

  it('supports conflict-safe node lookup by ancestor text path + raw lines and descendant checks', () => {
    const raw = loadFixture('enhancing-mindmap-v0-2-5-basic.md');
    const parsed = parseMindMap(raw);
    const deep = parsed.root!.children[1]!.children[1]!.children[2]!.children[0]!;

    expect(isMindMapDescendant(parsed, parsed.root!.children[1]!.id, deep.id)).toBe(true);
    expect(isMindMapDescendant(parsed, parsed.root!.children[0]!.id, deep.id)).toBe(false);

    const textPath = getMindMapNodeTextPath(parsed, deep.id);
    expect(textPath).toEqual([
      'PocketAgent Notes v2',
      'Features',
      'Editing workflow',
      'Add child (`Tab`)',
      'Deep nested detail',
    ]);

    // Insert lines above in an external edit; signature lookup still finds exact node!
    const externallyEdited = raw.replace('## Links & References\n', '## Links & References\n- New external link\n');
    const found = findMindMapNodeBySignature(externallyEdited, textPath, deep.rawLines);
    expect(found).not.toBeNull();
    expect(found!.startLine).toBe(deep.startLine + 1);
  });

  it('creates a valid Enhancing Mindmap v0.2.5 template with NO PocketAgent format-version stamp', () => {
    const md = createNewMindMapMarkdown('Architecture');
    expect(md).toContain(`${MINDMAP_FRONTMATTER_KEY}: basic`);
    expect(md).not.toContain('pa-');
    expect(md).not.toContain('minReaderVersion');
    const parsed = parseMindMap(md);
    expect(parsed.mode).toBe('basic');
    expect(parsed.root?.text).toBe('Architecture');
    expect(parsed.root?.children[0]?.text).toBe('Main Branch');
  });
});
