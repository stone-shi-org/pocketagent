import { describe, expect, it } from 'vitest';
import type { DocFileEntry, ObsidianVaultConfig } from '@pocketagent/protocol';
import {
  headingSlug,
  parseWikilinkInner,
  resolveAttachmentDir,
  resolveNewNotePath,
  resolveRelativeVaultHref,
  resolveWikilinkTarget,
} from './wikilink-resolver.js';

function file(path: string): DocFileEntry {
  return {
    path,
    name: path.split('/').pop() ?? path,
    isDir: false,
    size: 100,
    mtimeMs: 1_700_000_000_000,
    kind: path.endsWith('.md') ? 'text' : 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  };
}

function dir(path: string): DocFileEntry {
  return {
    path,
    name: path.split('/').pop() ?? path,
    isDir: true,
    size: 0,
    mtimeMs: 1_700_000_000_000,
    kind: 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  };
}

const VAULT_ENTRIES: DocFileEntry[] = [
  dir('Topics'),
  dir('Projects'),
  dir('Projects/Alpha'),
  dir('Projects/Beta'),
  dir('Assets'),
  file('Welcome.md'),
  file('Topics/Architecture.md'),
  file('Projects/Alpha/Notes.md'),
  file('Projects/Beta/Notes.md'),
  file('Notes.md'),
  file('Assets/diagram.png'),
  file('Projects/Alpha/diagram.png'),
];

describe('parseWikilinkInner', () => {
  it('parses plain wikilinks, aliases, headings, and block refs', () => {
    expect(parseWikilinkInner('Architecture')).toEqual({
      rawTarget: 'Architecture',
      targetPath: 'Architecture',
      heading: null,
      blockRef: null,
      alias: null,
    });
    expect(parseWikilinkInner('Topics/Architecture|Arch Doc')).toEqual({
      rawTarget: 'Topics/Architecture',
      targetPath: 'Topics/Architecture',
      heading: null,
      blockRef: null,
      alias: 'Arch Doc',
    });
    expect(parseWikilinkInner('Architecture#Overview|Jump')).toEqual({
      rawTarget: 'Architecture#Overview',
      targetPath: 'Architecture',
      heading: 'Overview',
      blockRef: null,
      alias: 'Jump',
    });
    expect(parseWikilinkInner('#Local Section')).toEqual({
      rawTarget: '#Local Section',
      targetPath: '',
      heading: 'Local Section',
      blockRef: null,
      alias: null,
    });
    expect(parseWikilinkInner('Welcome#^blk123')).toEqual({
      rawTarget: 'Welcome#^blk123',
      targetPath: 'Welcome',
      heading: null,
      blockRef: 'blk123',
      alias: null,
    });
  });
});

describe('resolveWikilinkTarget', () => {
  it('resolves unique basenames across nested folders (shortest unique path)', () => {
    const res = resolveWikilinkTarget('Architecture', VAULT_ENTRIES, 'Welcome.md');
    expect(res).toEqual({
      resolved: true,
      path: 'Topics/Architecture.md',
      isImage: false,
      isMarkdown: true,
      heading: null,
      blockRef: null,
      displayText: 'Architecture',
    });
  });

  it('resolves case-insensitively and preserves heading + alias', () => {
    const res = resolveWikilinkTarget('architecture#Overview|System Overview', VAULT_ENTRIES, 'Welcome.md');
    expect(res).toMatchObject({
      resolved: true,
      path: 'Topics/Architecture.md',
      heading: 'Overview',
      displayText: 'System Overview',
    });
  });

  it('disambiguates duplicate basenames by exact path, path suffix, or same folder', () => {
    // Explicit path suffix disambiguates `Alpha/Notes`
    expect(resolveWikilinkTarget('Alpha/Notes', VAULT_ENTRIES, 'Welcome.md')).toMatchObject({
      resolved: true,
      path: 'Projects/Alpha/Notes.md',
    });

    // Exact root path beats nested basename when linked as `Notes` from root
    expect(resolveWikilinkTarget('Notes', VAULT_ENTRIES, 'Welcome.md')).toMatchObject({
      resolved: true,
      path: 'Notes.md',
    });

    // Same-folder image beats another folder's image with same basename
    expect(resolveWikilinkTarget('diagram.png', VAULT_ENTRIES, 'Projects/Alpha/Notes.md')).toMatchObject({
      resolved: true,
      path: 'Projects/Alpha/diagram.png',
      isImage: true,
    });
  });

  it('resolves same-note heading links against sourcePath', () => {
    expect(resolveWikilinkTarget('#Goals', VAULT_ENTRIES, 'Topics/Architecture.md')).toMatchObject({
      resolved: true,
      path: 'Topics/Architecture.md',
      heading: 'Goals',
      displayText: '#Goals',
    });
  });

  it('returns unresolved result for missing notes', () => {
    expect(resolveWikilinkTarget('Missing Note|Create Me', VAULT_ENTRIES, 'Welcome.md')).toEqual({
      resolved: false,
      target: 'Missing Note',
      heading: null,
      blockRef: null,
      displayText: 'Create Me',
    });
  });

  it('resolves frontmatter aliases as fallback while letting exact filenames win (PA-193)', () => {
    const aliases = new Map<string, readonly string[]>([
      ['Topics/Architecture.md', ['System Design', 'Welcome']],
    ]);
    // Alias matches when no file has that basename
    expect(resolveWikilinkTarget('System Design', VAULT_ENTRIES, 'Welcome.md', aliases)).toMatchObject({
      resolved: true,
      path: 'Topics/Architecture.md',
    });
    // Exact filename `Welcome.md` beats another note's alias `"Welcome"`
    expect(resolveWikilinkTarget('Welcome', VAULT_ENTRIES, 'Topics/Architecture.md', aliases)).toMatchObject({
      resolved: true,
      path: 'Welcome.md',
    });
  });
});

describe('resolveRelativeVaultHref', () => {
  it('resolves relative markdown links and ignores external URLs', () => {
    expect(resolveRelativeVaultHref('https://example.com', VAULT_ENTRIES, 'Welcome.md')).toBeNull();
    expect(resolveRelativeVaultHref('./Architecture.md#Overview', VAULT_ENTRIES, 'Topics/Index.md')).toEqual({
      path: 'Topics/Architecture.md',
      heading: 'Overview',
      isImage: false,
      isMarkdown: true,
    });
    expect(resolveRelativeVaultHref('../Assets/diagram.png', VAULT_ENTRIES, 'Topics/Architecture.md')).toEqual({
      path: 'Assets/diagram.png',
      heading: null,
      isImage: true,
      isMarkdown: false,
    });
  });
});

describe('Obsidian vault config path helpers', () => {
  it('honors newFileLocation (root, current, folder) and explicit subpaths', () => {
    const rootCfg: ObsidianVaultConfig = {
      newFileLocation: 'root',
      newFileFolderPath: '',
      attachmentFolderPath: '',
      linkStyle: 'wikilink',
      dailyNotes: null,
    };
    expect(resolveNewNotePath('Idea', rootCfg, 'Topics/Architecture.md')).toBe('Idea.md');

    const currentCfg: ObsidianVaultConfig = { ...rootCfg, newFileLocation: 'current' };
    expect(resolveNewNotePath('Idea', currentCfg, 'Topics/Architecture.md')).toBe('Topics/Idea.md');

    const folderCfg: ObsidianVaultConfig = {
      ...rootCfg,
      newFileLocation: 'folder',
      newFileFolderPath: 'Inbox',
    };
    expect(resolveNewNotePath('Idea', folderCfg, 'Topics/Architecture.md')).toBe('Inbox/Idea.md');
    expect(resolveNewNotePath('Custom/Idea', folderCfg, 'Topics/Architecture.md')).toBe('Custom/Idea.md');
  });

  it('honors attachmentFolderPath conventions', () => {
    const base: ObsidianVaultConfig = {
      newFileLocation: 'root',
      newFileFolderPath: '',
      attachmentFolderPath: '',
      linkStyle: 'wikilink',
      dailyNotes: null,
    };
    expect(resolveAttachmentDir(base, 'Topics/Arch.md')).toBe('');
    expect(resolveAttachmentDir({ ...base, attachmentFolderPath: '.' }, 'Topics/Arch.md')).toBe('Topics');
    expect(resolveAttachmentDir({ ...base, attachmentFolderPath: './img' }, 'Topics/Arch.md')).toBe('Topics/img');
    expect(resolveAttachmentDir({ ...base, attachmentFolderPath: 'Assets' }, 'Topics/Arch.md')).toBe('Assets');
  });

  it('produces deterministic heading slugs', () => {
    expect(headingSlug('Hello, World! (v2)')).toBe('hello-world-v2');
    expect(headingSlug('Q41 News Feed Ranking: E6 Cheat Sheet (v3)')).toBe(
      headingSlug('Q41 News Feed Ranking E6 Cheat Sheet (v3)'),
    );
  });

  it('strips Obsidian escaped table pipe before alias in parseWikilinkInner', () => {
    expect(
      parseWikilinkInner('Ads Group#📝 Q19 Ads Creative Ranking, Cheat Sheet v2 (E6+)\\|Ads creative ranking'),
    ).toEqual({
      rawTarget: 'Ads Group#📝 Q19 Ads Creative Ranking, Cheat Sheet v2 (E6+)',
      targetPath: 'Ads Group',
      heading: '📝 Q19 Ads Creative Ranking, Cheat Sheet v2 (E6+)',
      blockRef: null,
      alias: 'Ads creative ranking',
    });
  });
});
