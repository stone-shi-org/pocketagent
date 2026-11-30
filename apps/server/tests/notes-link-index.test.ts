import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client';
import {
  MCP_MODERN_PROTOCOL_VERSIONS,
  NOTES_MCP_TOOL_NAMES,
  type McpScope,
  type NoteBacklinksResponse,
  type NoteRenamePreviewResponse,
  type NoteRenameResponse,
  type NoteVaultInfo,
  type UndoVaultChangeResponse,
  type VaultIndexNotesResponse,
  type VaultTagsResponse,
} from '@pocketagent/protocol';
import {
  computeShortestUniqueTarget,
  findUnlinkedMentions,
  parseNoteContent,
  resolveObsidianLinkTarget,
} from '../src/notes/link-parser.js';
import {
  PARALLEL_SAFE_TOOLS,
  findPlannerTool,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { authHeaders, createTestApp, waitFor, type TestApp } from './helpers.js';

/**
 * PA-193 (Notes 6): Server-side content-addressed link & tag index, Obsidian
 * fixture vault backlinks (linked & unlinked mentions), nested tags view,
 * per-vault Quick Switcher index, atomic link-updating rename/move with one
 * git commit and single undo, and read-only `get_backlinks` for Pocket Agents
 * and `/mcp` across both legacy and modern eras.
 */

type Era = 'legacy' | 'modern';
const ERAS: readonly Era[] = ['legacy', 'modern'];

interface AnyMcpClient {
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{ isError?: boolean; content: unknown }>;
  listTools(): Promise<{ tools: { name: string }[] }>;
  close(): Promise<void>;
}

const openClients: AnyMcpClient[] = [];
let t: TestApp | null = null;

afterEach(async () => {
  for (const c of openClients.splice(0)) {
    await c.close().catch(() => undefined);
  }
  await t?.cleanup();
  t = null;
});

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Vault Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Vault Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function writeVaultFile(vaultPath: string, relPath: string, content: string | Buffer): void {
  const abs = path.join(vaultPath, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function createTestAppWithNotes(opts?: {
  enableWatchers?: boolean;
  debounceMs?: number;
  maxWaitMs?: number;
}): Promise<TestApp> {
  return createTestApp(
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      enableDocWorkspaceWatchers: opts?.enableWatchers ?? false,
      ...(opts?.enableWatchers
        ? {
            docWorkspaceWatcherOptions: {
              debounceMs: opts.debounceMs ?? 40,
              maxWaitMs: opts.maxWaitMs ?? 120,
            },
          }
        : {}),
      enableNotesSync: false,
    },
  );
}

async function createVault(
  app: TestApp,
  name: string,
  folderName: string,
): Promise<NoteVaultInfo> {
  const res = await app.app.inject({
    method: 'POST',
    url: '/api/notes/vaults',
    headers: authHeaders(app.cookie),
    payload: {
      mode: 'new',
      name,
      parentDir: app.workspaceRoot,
      folderName,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const vault = res.json() as NoteVaultInfo;
  // Configure git identity locally so scoped commits work on hosts without global git config.
  gitIn(vault.path, ['config', 'user.name', 'Vault Tester']);
  gitIn(vault.path, ['config', 'user.email', 'tester@example.com']);
  return vault;
}

async function connectMcp(
  url: string,
  headers: Record<string, string>,
  era: Era,
): Promise<AnyMcpClient> {
  const endpoint = new URL(url);
  const requestInit = { headers };
  if (era === 'modern') {
    const client = new ModernClient(
      { name: 'notes6-modern', version: '2.0.0' },
      { versionNegotiation: { mode: { pin: MCP_MODERN_PROTOCOL_VERSIONS[0]! } } },
    );
    await client.connect(new ModernTransport(endpoint, { requestInit }));
    openClients.push(client as unknown as AnyMcpClient);
    return client as unknown as AnyMcpClient;
  }
  const client = new Client({ name: 'notes6-legacy', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit }));
  openClients.push(client as unknown as AnyMcpClient);
  return client as unknown as AnyMcpClient;
}

async function mintMcpToken(app: TestApp, scopes: McpScope[]): Promise<string> {
  const res = await app.app.inject({
    method: 'POST',
    url: '/api/mcp/tokens',
    headers: authHeaders(app.cookie),
    payload: { label: 'notes6-mcp', scopes },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { token: string }).token;
}

function buildObsidianFixtureVault(vaultPath: string): void {
  writeVaultFile(
    vaultPath,
    'Topics/Architecture.md',
    [
      '---',
      'aliases:',
      '  - System Design',
      '  - "Core, Blueprint"',
      'tags: [engineering/architecture, core]',
      '---',
      '# Architecture',
      '',
      '## Overview',
      'Core system architecture notes. ^arch-overview',
      '',
      '## Storage',
      'SQLite content-addressed derived tables. ^storage-decision',
      '',
      'See #engineering/architecture/storage for details.',
      '',
    ].join('\n'),
  );

  writeVaultFile(
    vaultPath,
    'Welcome.md',
    [
      '---',
      'tags: home, engineering/onboarding',
      '---',
      '# Welcome',
      '',
      'Read [[Architecture]] first and check [[Topics/Architecture#Storage|Storage Layer]].',
      'Decision reference: [[Architecture#^storage-decision]].',
      'Inline embed:',
      '![[Architecture#Overview]]',
      '| Topic | Link |',
      '| --- | --- |',
      '| Core | [[Architecture\\|Arch Table]] |',
      '',
      'Unlinked prose: Our System Design keeps the vault clean, and Core, Blueprint stays readable.',
      'Code and comments must be ignored:',
      '```markdown',
      '[[Architecture]] and System Design and #ignored/code-tag',
      '```',
      'Inline `[[Architecture]]` and `System Design` and `<!-- fake -->` are skipped.',
      '<!-- [[Architecture]] System Design #ignored/html-comment -->',
      'External URL: https://example.com/Architecture#Storage',
      'Diagram embed: ![[diagram.png|400]]',
      '',
    ].join('\n'),
  );

  writeVaultFile(
    vaultPath,
    'Projects/Alpha/Spec.md',
    [
      '---',
      'related: "[[System Design]]"',
      'aliases: [Alpha Blueprint]',
      'tags:',
      '  - engineering/alpha',
      '  - work/q4',
      '---',
      '# Alpha Spec',
      '',
      'Details link: [Spec Link](../../Topics/Architecture.md#Overview).',
      'Same-note self links: [[#Details]] and [[Spec]] should never appear as self-backlinks.',
      'Plain mention: Architecture review happens Friday, not Architectural trivia.',
      'Sibling note: [[Notes]] (resolves to same-folder Projects/Alpha/Notes.md).',
      'Explicit sibling disambiguation: [[Beta/Notes]] (resolves to Projects/Beta/Notes.md).',
      'Diagram markdown embed: ![Diagram](../../Assets/diagram.png)',
      '',
      '## Details',
      'Tagged #work/q4/launch and #work/q4.',
      '',
    ].join('\n'),
  );

  writeVaultFile(vaultPath, 'Projects/Alpha/Notes.md', '# Alpha Notes\n\nLinked back to [[Alpha Blueprint]].\n');
  writeVaultFile(vaultPath, 'Projects/Beta/Notes.md', '# Beta Notes\n\nMentions Architecture in passing.\n');
  writeVaultFile(vaultPath, 'Assets/diagram.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

describe('PA-193 (Notes 6): pure link parser & resolver', () => {
  it('parses frontmatter tags/aliases/wikilinks, body links, headings, blocks, and ignores code/comments', () => {
    const md = [
      '---',
      'aliases:',
      '  - "Alpha, One"',
      '  - Beta',
      'tags: [a/b, "#c"]',
      'parent: "[[Index]]"',
      '---',
      '# Heading One ^h1-blk',
      'Body [[Target#Sec|Label]] and ![[pic.png|300]] and [Rel](./other%20note.md#Sub) #a/b/c.',
      'Table: | [[Note\\|Table Alias]] |',
      '```ts',
      'const x = "[[Ignored]] #ignored";',
      '```',
      'Inline `[[AlsoIgnored]] #also-ignored` <!-- [[CommentIgnored]] -->',
      'Paragraph with block id. ^para-42',
    ].join('\n');

    const parsed = parseNoteContent(md);
    expect(parsed.aliases).toEqual(['Alpha, One', 'Beta']);
    expect(parsed.tags.map((x) => `${x.source}:${x.tag}`)).toEqual([
      'frontmatter:a/b',
      'frontmatter:c',
      'inline:a/b/c',
    ]);
    expect(parsed.headings).toEqual([{ heading: 'Heading One', level: 1, slug: 'heading-one', line: 8 }]);
    expect(parsed.blocks).toEqual([
      { blockId: 'h1-blk', line: 8 },
      { blockId: 'para-42', line: 15 },
    ]);
    expect(parsed.links.map((l) => ({
      syntax: l.syntax,
      isEmbed: l.isEmbed,
      rawTarget: l.rawTarget,
      heading: l.heading,
      displayText: l.displayText,
      inFrontmatter: l.inFrontmatter,
      escapedPipe: l.escapedPipe,
    }))).toEqual([
      {
        syntax: 'wikilink',
        isEmbed: false,
        rawTarget: 'Index',
        heading: null,
        displayText: null,
        inFrontmatter: true,
        escapedPipe: false,
      },
      {
        syntax: 'wikilink',
        isEmbed: false,
        rawTarget: 'Target',
        heading: 'Sec',
        displayText: 'Label',
        inFrontmatter: false,
        escapedPipe: false,
      },
      {
        syntax: 'wikilink',
        isEmbed: true,
        rawTarget: 'pic.png',
        heading: null,
        displayText: '300',
        inFrontmatter: false,
        escapedPipe: false,
      },
      {
        syntax: 'markdown',
        isEmbed: false,
        rawTarget: './other note.md',
        heading: 'Sub',
        displayText: 'Rel',
        inFrontmatter: false,
        escapedPipe: false,
      },
      {
        syntax: 'wikilink',
        isEmbed: false,
        rawTarget: 'Note',
        heading: null,
        displayText: 'Table Alias',
        inFrontmatter: false,
        escapedPipe: true,
      },
    ]);
  });

  it('computes shortest unique target paths and resolves by path, suffix, basename, and alias fallback', () => {
    const files = [
      'Welcome.md',
      'Topics/Architecture.md',
      'Projects/Alpha/Notes.md',
      'Projects/Beta/Notes.md',
      'Assets/diagram.png',
    ];
    const aliases = new Map<string, readonly string[]>([
      ['Topics/Architecture.md', ['System Design', 'Welcome']],
    ]);

    expect(computeShortestUniqueTarget('Topics/Architecture.md', files)).toBe('Architecture');
    expect(computeShortestUniqueTarget('Projects/Alpha/Notes.md', files)).toBe('Alpha/Notes');
    expect(computeShortestUniqueTarget('Assets/diagram.png', files)).toBe('diagram.png');

    // Alias resolves when no filename matches; exact filename beats alias.
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'System Design', heading: null, blockRef: null },
        'Welcome.md',
        { files, aliasesByPath: aliases },
      ),
    ).toEqual({ targetPath: 'Topics/Architecture.md', matchedByAlias: true });
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'Welcome', heading: null, blockRef: null },
        'Projects/Alpha/Notes.md',
        { files, aliasesByPath: aliases },
      ),
    ).toEqual({ targetPath: 'Welcome.md', matchedByAlias: false });
  });

  it('finds unlinked mentions respecting word boundaries and excluding existing links, code, and frontmatter', () => {
    const md = [
      '---',
      'title: Roadmap',
      '---',
      'We already linked [[Roadmap]] and [Roadmap](Roadmap.md).',
      'Unlinked mention: our Roadmap and Q4 Plan look solid, unlike Roadmaps.',
      'Skipped: `Roadmap`, #Roadmap, https://example.com/Roadmap.',
    ].join('\n');

    const mentions = findUnlinkedMentions(md, ['Roadmap', 'Q4 Plan']);
    expect(mentions.map((m) => ({ line: m.line, matchedText: m.matchedText, matchedTerm: m.matchedTerm }))).toEqual([
      { line: 5, matchedText: 'Roadmap', matchedTerm: 'Roadmap' },
      { line: 5, matchedText: 'Q4 Plan', matchedTerm: 'Q4 Plan' },
    ]);
  });
});

describe('PA-193 (Notes 6): Obsidian fixture vault backlinks, tags, quick switcher, no-op reindex', () => {
  it('matches Obsidian backlinks (linked & unlinked) on fixture vault and never writes into vault or .obsidian/', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'Knowledge', 'knowledge-vault');
    buildObsidianFixtureVault(vault.path);

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/backlinks?path=${encodeURIComponent('Topics/Architecture.md')}`,
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    const bl = res.json() as NoteBacklinksResponse;

    expect(bl.targetPath).toBe('Topics/Architecture.md');
    expect(bl.targetTitle).toBe('Architecture');
    expect(bl.aliases).toEqual(['System Design', 'Core, Blueprint']);

    // Linked mentions:
    // - Projects/Alpha/Spec.md: frontmatter `[[System Design]]` (alias!) + `[Spec Link](../../Topics/Architecture.md#Overview)`
    // - Welcome.md: `[[Architecture]]`, `[[Topics/Architecture#Storage|Storage Layer]]`, `[[Architecture#^storage-decision]]`,
    //   `![[Architecture#Overview]]`, `[[Architecture\|Arch Table]]`
    expect(bl.linkedFileCount).toBe(2);
    expect(bl.linkedCount).toBe(7);

    const specLinked = bl.linked.find((g) => g.sourcePath === 'Projects/Alpha/Spec.md');
    expect(specLinked).toBeDefined();
    expect(specLinked!.matches).toHaveLength(2);
    expect(specLinked!.matches[0]).toMatchObject({
      line: 2,
      syntax: 'wikilink',
      rawText: '[[System Design]]',
    });
    expect(specLinked!.matches[1]).toMatchObject({
      line: 10,
      syntax: 'markdown',
      heading: 'Overview',
      displayText: 'Spec Link',
    });
    // Verify context highlight bounds slice out the exact rawText
    for (const m of specLinked!.matches) {
      expect(m.context.slice(m.matchStart, m.matchEnd)).toBe(m.rawText);
    }

    const welcomeLinked = bl.linked.find((g) => g.sourcePath === 'Welcome.md');
    expect(welcomeLinked).toBeDefined();
    expect(welcomeLinked!.matches).toHaveLength(5);
    expect(welcomeLinked!.matches.some((m) => m.blockRef === 'storage-decision')).toBe(true);
    expect(welcomeLinked!.matches.some((m) => m.isEmbed && m.heading === 'Overview')).toBe(true);
    expect(welcomeLinked!.matches.some((m) => m.displayText === 'Arch Table')).toBe(true);

    // Unlinked mentions:
    // - Projects/Alpha/Spec.md: "Architecture" (NOT "Architectural")
    // - Projects/Beta/Notes.md: "Architecture"
    // - Welcome.md: "System Design" + "Core, Blueprint" (code blocks, inline code, HTML comments, URLs ignored)
    expect(bl.unlinkedFileCount).toBe(3);
    expect(bl.unlinkedCount).toBe(4);
    expect(bl.unlinked.find((g) => g.sourcePath === 'Projects/Alpha/Spec.md')?.matches.map((m) => m.matchedText)).toEqual([
      'Architecture',
    ]);
    expect(bl.unlinked.find((g) => g.sourcePath === 'Projects/Beta/Notes.md')?.matches.map((m) => m.matchedText)).toEqual([
      'Architecture',
    ]);
    expect(bl.unlinked.find((g) => g.sourcePath === 'Welcome.md')?.matches.map((m) => m.matchedTerm)).toEqual([
      'System Design',
      'Core, Blueprint',
    ]);

    // Self-links on Spec.md must NOT appear in Spec.md's own backlinks; Alpha/Notes.md's alias link DOES appear.
    const specBlRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/backlinks?path=${encodeURIComponent('Projects/Alpha/Spec.md')}`,
      headers: authHeaders(t.cookie),
    });
    const specBl = specBlRes.json() as NoteBacklinksResponse;
    expect(specBl.linked.map((g) => g.sourcePath)).toEqual(['Projects/Alpha/Notes.md']);
    expect(specBl.unlinked).toEqual([]);

    // Same-folder vs explicit-suffix disambiguation for duplicate `Notes.md`
    const alphaNotesBl = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/backlinks?path=${encodeURIComponent('Projects/Alpha/Notes.md')}`,
        headers: authHeaders(t.cookie),
      })
    ).json() as NoteBacklinksResponse;
    expect(alphaNotesBl.linked.map((g) => g.sourcePath)).toEqual(['Projects/Alpha/Spec.md']);

    const betaNotesBl = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/backlinks?path=${encodeURIComponent('Projects/Beta/Notes.md')}`,
        headers: authHeaders(t.cookie),
      })
    ).json() as NoteBacklinksResponse;
    expect(betaNotesBl.linked.map((g) => g.sourcePath)).toEqual(['Projects/Alpha/Spec.md']);

    // Non-Markdown attachment backlinks (wikilink embed + markdown image embed)
    const imgBl = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/backlinks?path=${encodeURIComponent('Assets/diagram.png')}`,
        headers: authHeaders(t.cookie),
      })
    ).json() as NoteBacklinksResponse;
    expect(imgBl.linkedCount).toBe(2);
    expect(imgBl.linked.map((g) => g.sourcePath)).toEqual(['Projects/Alpha/Spec.md', 'Welcome.md']);

    // Invariant: index never writes any file into the vault or creates `.obsidian/`.
    expect(fs.existsSync(path.join(vault.path, '.obsidian'))).toBe(false);
    const rootEntries = fs.readdirSync(vault.path).filter((n) => n !== '.git');
    expect(rootEntries.sort()).toEqual(['Assets', 'Projects', 'Topics', 'Welcome.md']);
  });

  it('indexing an unchanged file is a strict no-op, and copying identical content reuses content-addressed parse cache', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'NoOp', 'noop-vault');
    buildObsidianFixtureVault(vault.path);

    // Initial index parses all 5 markdown files once.
    t.app.pocket.notesLinks.resetStats();
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    expect(t.app.pocket.notesLinks.stats.filesParsed).toBe(5);

    // Re-indexing a single unchanged file AND the whole unchanged vault: 0 parses, 0 DB writes!
    t.app.pocket.notesLinks.resetStats();
    const singleRes = t.app.pocket.notesLinks.indexFile(vault.id, 'Welcome.md');
    expect(singleRes).toEqual({ changed: false, reparsed: false, aliasesChanged: false });
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    expect(t.app.pocket.notesLinks.stats.filesParsed).toBe(0);
    expect(t.app.pocket.notesLinks.stats.dbWrites).toBe(0);
    expect(t.app.pocket.notesLinks.stats.skippedUnchanged).toBeGreaterThanOrEqual(6);

    // Editing ONLY one file re-parses ONLY that 1 file.
    t.app.pocket.notesLinks.resetStats();
    writeVaultFile(vault.path, 'Projects/Beta/Notes.md', '# Beta Notes\n\nUpdated with [[Architecture]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    expect(t.app.pocket.notesLinks.stats.filesParsed).toBe(1);
    expect(t.app.pocket.notesLinks.stats.skippedUnchanged).toBe(4);

    // Creating a duplicate copy with identical content hits `note_parsed_cache` (0 parses).
    t.app.pocket.notesLinks.resetStats();
    const betaBytes = fs.readFileSync(path.join(vault.path, 'Projects/Beta/Notes.md'));
    writeVaultFile(vault.path, 'Projects/Beta/NotesCopy.md', betaBytes);
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    expect(t.app.pocket.notesLinks.stats.filesParsed).toBe(0);
    expect(t.app.pocket.notesLinks.stats.cacheHits).toBe(1);
  });

  it('updates link & tag index live via Notes 2 file watcher on external edits', async () => {
    t = await createTestAppWithNotes({ enableWatchers: true, debounceMs: 40, maxWaitMs: 120 });
    const vault = await createVault(t, 'Live', 'live-vault');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'Source.md', '# Source\n\nInitial text.\n');
    await t.app.pocket.docWorkspaces.rescanAndRetryWatcher(vault.id);
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Target.md').linkedCount).toBe(0);

    // Edit Source.md outside PocketAgent; Notes 2 watcher triggers live reindex.
    writeVaultFile(vault.path, 'Source.md', '# Source\n\nNow links to [[Target]] #live/tag.\n');

    await waitFor(() => {
      const bl = t!.app.pocket.notesLinks.getBacklinks(vault.id, 'Target.md');
      const tags = t!.app.pocket.notesLinks.getTags(vault.id, 'live');
      return bl.linkedCount === 1 && (tags.matchingPaths?.includes('Source.md') ?? false);
    }, 5_000);
  });

  it('aggregates nested tags (#a/b/c) with unique note counts, filters notes, and scopes Quick Switcher index per vault', async () => {
    t = await createTestAppWithNotes();
    const v1 = await createVault(t, 'Knowledge', 'knowledge-vault');
    const v2 = await createVault(t, 'Private', 'private-vault');
    buildObsidianFixtureVault(v1.path);
    writeVaultFile(v2.path, 'Secret.md', '---\naliases: [Hidden]\ntags: [secret/top]\n---\n# Secret\n');

    // Nested tag rollup in v1:
    // - `engineering` appears in Topics/Architecture.md (`engineering/architecture` + `engineering/architecture/storage`),
    //   Welcome.md (`engineering/onboarding`), and Projects/Alpha/Spec.md (`engineering/alpha`) => unique count = 3!
    // - `work` appears ONLY via `work/q4` and `work/q4/launch` on Projects/Alpha/Spec.md => unique count = 1, directCount = 0!
    const tagsRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${v1.id}/tags?tag=${encodeURIComponent('engineering')}`,
      headers: authHeaders(t.cookie),
    });
    expect(tagsRes.statusCode).toBe(200);
    const tagsData = tagsRes.json() as VaultTagsResponse;
    const byTag = new Map(tagsData.tags.map((item) => [item.tag, item]));

    expect(byTag.get('engineering')).toMatchObject({ count: 3, directCount: 0 });
    expect(byTag.get('engineering/architecture')).toMatchObject({ count: 1, directCount: 1 });
    expect(byTag.get('engineering/architecture/storage')).toMatchObject({ count: 1, directCount: 1 });
    expect(byTag.get('work')).toMatchObject({ count: 1, directCount: 0 });
    expect(byTag.get('work/q4')).toMatchObject({ count: 1, directCount: 1 });
    expect(byTag.get('work/q4/launch')).toMatchObject({ count: 1, directCount: 1 });
    // Ignored code/comment tags must never leak into the index.
    expect(byTag.has('ignored')).toBe(false);
    expect(byTag.has('secret')).toBe(false);

    expect(tagsData.filteredTag).toBe('engineering');
    expect(tagsData.matchingPaths).toEqual([
      'Projects/Alpha/Spec.md',
      'Topics/Architecture.md',
      'Welcome.md',
    ]);

    // Quick Switcher index returns titles, aliases, tags strictly scoped to v1 (no v2 notes).
    const idxRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${v1.id}/index/notes`,
      headers: authHeaders(t.cookie),
    });
    expect(idxRes.statusCode).toBe(200);
    const idxData = idxRes.json() as VaultIndexNotesResponse;
    expect(idxData.notes.some((n) => n.path === 'Secret.md')).toBe(false);
    const archItem = idxData.notes.find((n) => n.path === 'Topics/Architecture.md');
    expect(archItem).toMatchObject({
      title: 'Architecture',
      aliases: ['System Design', 'Core, Blueprint'],
      isMarkdown: true,
    });
    expect(archItem!.tags).toEqual(
      expect.arrayContaining(['core', 'engineering/architecture', 'engineering/architecture/storage']),
    );
  });
});

describe('PA-193 (Notes 6): link-updating rename/move, vault link styles, one git commit, single undo', () => {
  it('previews affected notes, rewrites every inbound link (wikilink style), makes one git commit, and undoes in one undo', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'WikiVault', 'wiki-vault');
    buildObsidianFixtureVault(vault.path);
    // Commit initial vault state and leave an unrelated dirty file to verify scoped staging.
    gitIn(vault.path, ['add', '-A']);
    gitIn(vault.path, ['commit', '-m', 'Initial vault']);
    writeVaultFile(vault.path, 'Scratch.md', '# Unrelated dirty note\n');
    const commitsBefore = gitIn(vault.path, ['rev-list', '--count', 'HEAD']);

    const welcomeBefore = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    const specBefore = fs.readFileSync(path.join(vault.path, 'Projects/Alpha/Spec.md'), 'utf8');
    const archBefore = fs.readFileSync(path.join(vault.path, 'Topics/Architecture.md'), 'utf8');

    // 1. Preview rename
    const previewRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename/preview`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'Topics/Architecture.md', toPath: 'Topics/System Architecture.md' },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as NoteRenamePreviewResponse;
    expect(preview.affectedNoteCount).toBe(2);
    expect(preview.totalLinkUpdates).toBe(7);
    expect(preview.linkStyle).toBe('wikilink');
    expect(preview.affectedNotes.map((n) => n.path)).toEqual([
      'Projects/Alpha/Spec.md',
      'Welcome.md',
    ]);

    // 2. Execute atomic rename + link updates
    const renameRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'Topics/Architecture.md', toPath: 'Topics/System Architecture.md' },
    });
    expect(renameRes.statusCode).toBe(200);
    const renamed = renameRes.json() as NoteRenameResponse;
    expect(renamed.ok).toBe(true);
    expect(renamed.changeId).toMatch(/^rename_/);
    expect(renamed.totalLinkUpdates).toBe(7);
    expect(renamed.updatedNotePaths.sort()).toEqual(['Projects/Alpha/Spec.md', 'Welcome.md']);
    expect(renamed.commitSha).toBeTruthy();

    // File moved cleanly
    expect(fs.existsSync(path.join(vault.path, 'Topics/Architecture.md'))).toBe(false);
    expect(fs.existsSync(path.join(vault.path, 'Topics/System Architecture.md'))).toBe(true);

    // Every inbound link updated cleanly (preserving headings, block refs, embeds, escaped table pipe, aliases)
    const welcomeAfter = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    expect(welcomeAfter).toContain('Read [[System Architecture]] first and check [[System Architecture#Storage|Storage Layer]].');
    expect(welcomeAfter).toContain('Decision reference: [[System Architecture#^storage-decision]].');
    expect(welcomeAfter).toContain('![[System Architecture#Overview]]');
    expect(welcomeAfter).toContain('| Core | [[System Architecture\\|Arch Table]] |');
    // Code blocks & HTML comments stay completely untouched!
    expect(welcomeAfter).toContain('[[Architecture]] and System Design and #ignored/code-tag');
    expect(welcomeAfter).toContain('<!-- [[Architecture]] System Design #ignored/html-comment -->');

    const specAfter = fs.readFileSync(path.join(vault.path, 'Projects/Alpha/Spec.md'), 'utf8');
    expect(specAfter).toContain('related: "[[System Architecture|System Design]]"');
    expect(specAfter).toContain('Details link: [[System Architecture#Overview|Spec Link]].');

    // Exactly ONE new git commit containing ONLY the rename + updated notes (Scratch.md remains untracked!)
    const commitsAfter = gitIn(vault.path, ['rev-list', '--count', 'HEAD']);
    expect(Number(commitsAfter)).toBe(Number(commitsBefore) + 1);
    const committedFiles = gitIn(vault.path, ['show', '--pretty=', '--no-renames', '--name-only', 'HEAD'])
      .split('\n')
      .filter(Boolean)
      .sort();
    expect(committedFiles).toEqual([
      'Projects/Alpha/Spec.md',
      'Topics/Architecture.md',
      'Topics/System Architecture.md',
      'Welcome.md',
    ]);
    expect(gitIn(vault.path, ['status', '--porcelain'])).toContain('?? Scratch.md');

    // Backlinks immediately point to the new path
    const newBl = t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/System Architecture.md');
    expect(newBl.linkedCount).toBe(7);

    // 3. Single undo reverts BOTH the file rename AND every rewritten inbound link!
    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(renamed.changeId)}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(undoRes.statusCode).toBe(200);
    const undone = undoRes.json() as UndoVaultChangeResponse;
    expect(undone.ok).toBe(true);
    expect(undone.skippedConflicts).toEqual([]);
    expect(undone.restoredPaths.sort()).toEqual([
      'Projects/Alpha/Spec.md',
      'Topics/Architecture.md',
      'Welcome.md',
    ]);

    expect(fs.existsSync(path.join(vault.path, 'Topics/System Architecture.md'))).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Architecture.md'), 'utf8')).toBe(archBefore);
    expect(fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8')).toBe(welcomeBefore);
    expect(fs.readFileSync(path.join(vault.path, 'Projects/Alpha/Spec.md'), 'utf8')).toBe(specBefore);

    // Backlinks return to original path
    expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/Architecture.md').linkedCount).toBe(7);
  });

  it('respects .obsidian/app.json useMarkdownLinks: true and rebases outgoing relative links on folder move', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'MdLinkVault', 'mdlink-vault');

    // Configure Obsidian markdown link style strictly read-only.
    writeVaultFile(
      vault.path,
      '.obsidian/app.json',
      JSON.stringify({ useMarkdownLinks: true, newLinkFormat: 'relative' }),
    );
    writeVaultFile(
      vault.path,
      'Topics/Guide.md',
      '---\nrelated: "[[Sibling]]"\n---\n# Guide\n\nSee [Sibling](./Sibling.md) for companion details.\n',
    );
    writeVaultFile(vault.path, 'Topics/Sibling.md', '# Sibling\n\nPoints to [Guide](./Guide.md#Intro).\n');
    writeVaultFile(
      vault.path,
      'Index.md',
      '---\nmain: "[[Guide]]"\n---\n# Index\n\nRead [My Guide](Topics/Guide.md) and [[Guide]].\n',
    );

    gitIn(vault.path, ['add', '-A', '--', 'Topics', 'Index.md']);
    gitIn(vault.path, ['commit', '-m', 'Initial markdown-link vault']);

    const guideBefore = fs.readFileSync(path.join(vault.path, 'Topics/Guide.md'), 'utf8');
    const siblingBefore = fs.readFileSync(path.join(vault.path, 'Topics/Sibling.md'), 'utf8');
    const indexBefore = fs.readFileSync(path.join(vault.path, 'Index.md'), 'utf8');

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'Topics/Guide.md', toPath: 'Archive/New Guide.md' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as NoteRenameResponse;
    expect(body.linkStyle).toBe('markdown');

    // Inbound links use percent-encoded Markdown link style; frontmatter wikilink stays valid YAML wikilink!
    const indexAfter = fs.readFileSync(path.join(vault.path, 'Index.md'), 'utf8');
    expect(indexAfter).toContain('main: "[[Archive/New Guide]]"');
    expect(indexAfter).toContain('Read [My Guide](Archive/New%20Guide.md) and [New Guide](Archive/New%20Guide.md).');

    const siblingAfter = fs.readFileSync(path.join(vault.path, 'Topics/Sibling.md'), 'utf8');
    expect(siblingAfter).toContain('Points to [New Guide](../Archive/New%20Guide.md#Intro).');

    // Outgoing relative markdown link inside the moved note rebased automatically!
    const guideAfter = fs.readFileSync(path.join(vault.path, 'Archive/New Guide.md'), 'utf8');
    expect(guideAfter).toContain('See [Sibling](../Topics/Sibling.md) for companion details.');

    // Single undo restores the moved note (with its original relative link), every inbound note, and removes empty Archive/!
    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(body.changeId)}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(undoRes.statusCode).toBe(200);
    expect((undoRes.json() as UndoVaultChangeResponse).ok).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Archive'))).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Guide.md'), 'utf8')).toBe(guideBefore);
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Sibling.md'), 'utf8')).toBe(siblingBefore);
    expect(fs.readFileSync(path.join(vault.path, 'Index.md'), 'utf8')).toBe(indexBefore);
  });

  it('updates inbound links on folder move and reverts cleanly in one undo', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'FolderVault', 'folder-vault');
    writeVaultFile(vault.path, 'Projects/Alpha/Plan.md', '# Plan\n');
    writeVaultFile(vault.path, 'Projects/Beta/Plan.md', '# Beta Plan\n');
    writeVaultFile(vault.path, 'Home.md', 'Check [[Alpha/Plan]] and [[Beta/Plan]].\n');

    const homeBefore = fs.readFileSync(path.join(vault.path, 'Home.md'), 'utf8');

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'Projects/Alpha', toPath: 'Archive/Gamma' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as NoteRenameResponse;
    expect(body.isDir).toBe(true);
    expect(body.movedFileCount).toBe(1);
    expect(fs.readFileSync(path.join(vault.path, 'Home.md'), 'utf8')).toBe(
      'Check [[Gamma/Plan]] and [[Beta/Plan]].\n',
    );

    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(body.changeId)}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(undoRes.statusCode).toBe(200);
    expect((undoRes.json() as UndoVaultChangeResponse).ok).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Projects/Alpha/Plan.md'))).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, 'Home.md'), 'utf8')).toBe(homeBefore);
  });
});

describe('PA-193 (Notes 6): agent exposure — Pocket Agent get_backlinks and /mcp get_backlinks', () => {
  it('exposes read-only parallel-safe get_backlinks to Pocket Agents with nonce-fenced context', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'Knowledge', 'knowledge-vault');
    buildObsidianFixtureVault(vault.path);

    const tool = findPlannerTool('get_backlinks');
    expect(tool).toBeDefined();
    expect(tool!.readOnly).toBe(true);
    expect(PARALLEL_SAFE_TOOLS.has('get_backlinks')).toBe(true);

    const deps = {
      docWorkspaces: t.app.pocket.docWorkspaces,
      notesLinks: t.app.pocket.notesLinks,
      docWorkspaceId: vault.id,
      docWorkspacePath: vault.path,
    } as unknown as PlannerToolDeps;

    const result = await tool!.execute(deps, { path: 'Topics/Architecture.md' });
    expect(typeof result).toBe('string');
    const text = result as string;
    expect(text).toContain('vault="Knowledge"');
    expect(text).toContain('linked=7 in 2 notes');
    expect(text).toContain('unlinked=4 in 3 notes');
    expect(text).toContain('<<<FILE backlinks:Knowledge/Topics/Architecture.md');
    expect(text).toContain('Welcome.md');
    expect(text).toContain('Projects/Alpha/Spec.md');

    // Also resolves by Obsidian wikilink name (`Architecture`) with explicit `vault`
    const byName = await tool!.execute(
      { ...deps, docWorkspaceId: null, docWorkspacePath: null },
      { vault: 'Knowledge', path: 'Architecture', includeUnlinked: false },
    );
    expect(typeof byName).toBe('string');
    expect(byName as string).toContain('path="Topics/Architecture.md"');
    expect(byName as string).not.toContain('## Unlinked mentions');
  });

  for (const era of ERAS) {
    it(`/mcp exposes read-only get_backlinks next to search_notes [${era}]`, async () => {
      t = await createTestAppWithNotes();
      const vault = await createVault(t, 'Knowledge', 'knowledge-vault');
      buildObsidianFixtureVault(vault.path);

      await t.app.listen({ port: 0, host: '127.0.0.1' });
      const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

      const readToken = await mintMcpToken(t, ['read']);
      const client = await connectMcp(`${baseUrl}/mcp`, { authorization: `Bearer ${readToken}` }, era);

      const { tools } = await client.listTools();
      const names = tools.map((item) => item.name);
      expect(names).toContain('get_backlinks');
      expect(NOTES_MCP_TOOL_NAMES).toContain('get_backlinks');

      const res = await client.callTool({
        name: 'get_backlinks',
        arguments: { vault: 'Knowledge', path: 'Topics/Architecture.md' },
      });
      expect(res.isError).not.toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
      const payload = JSON.parse(text) as {
        vault: string;
        targetPath: string;
        linkedCount: number;
        unlinkedCount: number;
        linked: Array<{ sourcePath: string; matches: Array<{ context: string }> }>;
        unlinked: Array<{ sourcePath: string; matches: Array<{ context: string }> }>;
      };

      expect(payload.vault).toBe('Knowledge');
      expect(payload.targetPath).toBe('Topics/Architecture.md');
      expect(payload.linkedCount).toBe(7);
      expect(payload.unlinkedCount).toBe(4);
      // Every context line must be wrapped in an untrusted-data fence.
      expect(payload.linked[0]!.matches[0]!.context).toContain('<<<FILE note:Knowledge/');
      expect(payload.unlinked[0]!.matches[0]!.context).toContain('<<<FILE note:Knowledge/');

      // `.obsidian/` paths are refused
      const obs = await client.callTool({
        name: 'get_backlinks',
        arguments: { vault: 'Knowledge', path: '.obsidian/app.json' },
      });
      expect(obs.isError).toBe(true);
    });
  }
});
