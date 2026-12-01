import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
  compileVaultResolutionIndex,
  computeRewrittenLink,
  computeShortestUniqueTarget,
  findUnlinkedMentions,
  parseNoteContent,
  resolveObsidianLinkTarget,
} from '../src/notes/link-parser.js';
import {
  DocVersionConflictError,
  DocWorkspacePartialUndoError,
  type FileLockToken,
} from '../src/doc-workspaces/index.js';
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
    // 5 wikilinks in Welcome.md + 1 markdown link in Projects/Alpha/Spec.md.
    // Frontmatter alias `[[System Design]]` still resolves to the renamed note, so Obsidian leaves it alone.
    expect(preview.totalLinkUpdates).toBe(6);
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
    expect(renamed.totalLinkUpdates).toBe(6);
    expect(renamed.updatedNotePaths.sort()).toEqual(['Projects/Alpha/Spec.md', 'Welcome.md']);
    expect(renamed.commitSha).toBeTruthy();

    // File moved cleanly
    expect(fs.existsSync(path.join(vault.path, 'Topics/Architecture.md'))).toBe(false);
    expect(fs.existsSync(path.join(vault.path, 'Topics/System Architecture.md'))).toBe(true);

    // Every inbound link updated cleanly (preserving headings, block refs, embeds, escaped table pipe, original syntax)
    const welcomeAfter = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    expect(welcomeAfter).toContain('Read [[System Architecture]] first and check [[System Architecture#Storage|Storage Layer]].');
    expect(welcomeAfter).toContain('Decision reference: [[System Architecture#^storage-decision]].');
    expect(welcomeAfter).toContain('![[System Architecture#Overview]]');
    expect(welcomeAfter).toContain('| Core | [[System Architecture\\|Arch Table]] |');
    // Code blocks & HTML comments stay completely untouched!
    expect(welcomeAfter).toContain('[[Architecture]] and System Design and #ignored/code-tag');
    expect(welcomeAfter).toContain('<!-- [[Architecture]] System Design #ignored/html-comment -->');

    const specAfter = fs.readFileSync(path.join(vault.path, 'Projects/Alpha/Spec.md'), 'utf8');
    // Frontmatter alias link stays untouched because `System Design` still resolves to the renamed note.
    expect(specAfter).toContain('related: "[[System Design]]"');
    // Markdown link preserves its original Markdown syntax even in a wikilink-default vault!
    expect(specAfter).toContain('Details link: [Spec Link](../../Topics/System%20Architecture.md#Overview).');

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

    // Each link preserves its own original syntax (Markdown stays Markdown, wikilink stays wikilink)
    // while following `.obsidian/app.json` `newLinkFormat: 'relative'`.
    const indexAfter = fs.readFileSync(path.join(vault.path, 'Index.md'), 'utf8');
    expect(indexAfter).toContain('main: "[[Archive/New Guide]]"');
    expect(indexAfter).toContain('Read [My Guide](Archive/New%20Guide.md) and [[Archive/New Guide]].');

    const siblingAfter = fs.readFileSync(path.join(vault.path, 'Topics/Sibling.md'), 'utf8');
    // Markdown link text `[Guide]` is preserved verbatim (matching Obsidian) while href updates.
    expect(siblingAfter).toContain('Points to [Guide](../Archive/New%20Guide.md#Intro).');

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

describe('PA-193 review fixes: linear-time parsing, scoped O(1) resolution, atomic rename rollback, syntax/title/relative fidelity', () => {
  it('parses very large and adversarial Markdown notes in linear time without blocking the event loop', () => {
    const cases: Array<{ name: string; text: string; expectedLinks: number; maxMs: number }> = [
      { name: 'unclosed [ x 40,000 (80 KB)', text: '[ '.repeat(40_000), expectedLinks: 0, maxMs: 500 },
      { name: 'unclosed [a]( x 40,000 (160 KB)', text: '[a]('.repeat(40_000), expectedLinks: 0, maxMs: 500 },
      {
        name: '280 KB task list with no blank lines',
        text: '- [ ] Finish task item with some description text here\n'.repeat(5_200),
        expectedLinks: 0,
        maxMs: 500,
      },
      {
        name: '280 KB task list with unclosed [ per line',
        text: '- [ ] Finish [task item with some description text here\n'.repeat(5_200),
        expectedLinks: 0,
        maxMs: 500,
      },
      { name: 'unclosed backticks x 40,000', text: '` '.repeat(40_000), expectedLinks: 0, maxMs: 500 },
      {
        name: '1 MB note with 20,000 real links',
        text: 'See [[Alpha]] and [Beta](Beta.md) #work/perf.\n'.repeat(10_000) + 'x'.repeat(600_000),
        expectedLinks: 20_000,
        maxMs: 1_500,
      },
    ];

    for (const c of cases) {
      const start = performance.now();
      const parsed = parseNoteContent(c.text);
      const elapsedMs = performance.now() - start;
      expect(parsed.links.length, c.name).toBe(c.expectedLinks);
      expect(elapsedMs, `${c.name} took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(c.maxMs);
    }
  });

  it('resolves 50,000 links across 5,000 files in O(1) per lookup and scopes live creation recomputes to matching target keys only', async () => {
    // 1. Scale check on compiled O(1) index (previously ~4 minutes at O(files * links)).
    const files = Array.from({ length: 5_000 }, (_, i) => `Folder${i % 50}/Sub${i % 10}/Note-${i}.md`);
    const aliases = new Map<string, readonly string[]>();
    for (let i = 0; i < 500; i++) {
      aliases.set(files[i]!, [`Alias ${i}`]);
    }
    const t0 = performance.now();
    const compiled = compileVaultResolutionIndex(files, aliases);
    let resolvedCount = 0;
    for (let i = 0; i < 50_000; i++) {
      const target =
        i % 10 === 0
          ? `Alias ${i % 500}`
          : i % 3 === 0
            ? `Sub${i % 10}/Note-${i % 5_000}`
            : `Note-${i % 5_000}`;
      const hit = resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: target, heading: null, blockRef: null },
        files[i % 5_000]!,
        compiled,
      );
      if (hit) resolvedCount++;
    }
    const elapsedMs = performance.now() - t0;
    expect(resolvedCount).toBe(50_000);
    expect(elapsedMs).toBeLessThan(2_000);

    // 2. Live event scoping: creating an unrelated attachment (e.g. image paste) must re-resolve 0 links;
    //    creating a file that satisfies a dangling link re-resolves only links matching its basename.
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'ScopedVault', 'scoped-vault');
    writeVaultFile(vault.path, 'Alpha.md', '# Alpha\n\nLinks to [[Beta]] and ![[future-chart.png]].\n');
    writeVaultFile(vault.path, 'Beta.md', '# Beta\n\nLinks to [[Alpha]] and [[Gamma]].\n');
    writeVaultFile(vault.path, 'Gamma.md', '# Gamma\n\nLinks to [[Beta]].\n');
    await t.app.pocket.docWorkspaces.rescanAndRetryWatcher(vault.id);
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    // Paste an unrelated image via attachment landing -> `file_changed` with `created: true`, non-md.
    t.app.pocket.notesLinks.resetStats();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const uploadRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=${encodeURIComponent('unrelated-paste.png')}`,
      headers: {
        ...authHeaders(t.cookie),
        'content-type': 'image/png',
      },
      payload: pngBytes,
    });
    expect(uploadRes.statusCode).toBe(201);
    expect(t.app.pocket.notesLinks.stats.linksReResolved).toBe(0);

    // Creating an unrelated note re-resolves ONLY its own links (0 links in existing notes).
    t.app.pocket.notesLinks.resetStats();
    const createRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/note`,
      headers: authHeaders(t.cookie),
      payload: { path: 'BrandNew.md', content: '# Brand New\n\nPoints to [[Alpha]].\n' },
    });
    expect(createRes.statusCode).toBe(201);
    expect(t.app.pocket.notesLinks.stats.linksReResolved).toBe(1);

    // Creating `Assets/future-chart.png` (referenced by Alpha.md) re-resolves ONLY that 1 matching link!
    t.app.pocket.notesLinks.resetStats();
    writeVaultFile(vault.path, 'Assets/future-chart.png', pngBytes);
    await t.app.pocket.docWorkspaces.registerLandedFile(
      vault.id,
      'Assets/future-chart.png',
      path.join(vault.path, 'Assets/future-chart.png'),
    );
    expect(t.app.pocket.notesLinks.stats.linksReResolved).toBe(1);
    const chartBl = t.app.pocket.notesLinks.getBacklinks(vault.id, 'Assets/future-chart.png');
    expect(chartBl.linkedCount).toBe(1);
    expect(chartBl.linked[0]!.sourcePath).toBe('Alpha.md');
  });

  it('rolls back rename and earlier link rewrites atomically on a mid-way partial rename failure', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'AtomicVault', 'atomic-vault');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nLinks to [[Target]].\n');
    writeVaultFile(vault.path, 'B.md', '# B\n\nLinks to [[Target]].\n');
    gitIn(vault.path, ['add', '-A']);
    gitIn(vault.path, ['commit', '-m', 'Initial atomic test vault']);

    const commitsBefore = gitIn(vault.path, ['rev-list', '--count', 'HEAD']);
    const targetBefore = fs.readFileSync(path.join(vault.path, 'Target.md'), 'utf8');
    const aBefore = fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8');

    // Simulate a concurrent external edit to `B.md` landing AFTER `A.md` is rewritten
    // so `saveTextFile` for `B.md` hits a real `DocVersionConflictError`.
    const origSaveTextFile = t.app.pocket.docWorkspaces.saveTextFile.bind(t.app.pocket.docWorkspaces);
    let saveCalls = 0;
    const concurrentBContent = '# B\n\nConcurrent agent edit still linking [[Target]].\n';
    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      saveCalls++;
      if (relPath === 'B.md') {
        writeVaultFile(vault.path, 'B.md', concurrentBContent);
      }
      return origSaveTextFile(wsId, relPath, content, baseVersion, actor, opts);
    };

    try {
      const renameRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/rename`,
        headers: authHeaders(t.cookie),
        payload: { fromPath: 'Target.md', toPath: 'Renamed.md' },
      });
      expect(renameRes.statusCode).toBe(409);
      expect(renameRes.json()).toMatchObject({ error: { code: 'version_conflict' } });
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = origSaveTextFile;
    }

    // Both A.md (succeeded) and B.md (failed) were attempted.
    expect(saveCalls).toBe(2);
    // Target.md is restored to its original path and Renamed.md is gone.
    expect(fs.existsSync(path.join(vault.path, 'Target.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Renamed.md'))).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'Target.md'), 'utf8')).toBe(targetBefore);
    // Earlier rewrite on A.md was rolled back to its exact original text (no broken [[Renamed]]!).
    expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toBe(aBefore);
    // B.md kept the concurrent external edit intact.
    expect(fs.readFileSync(path.join(vault.path, 'B.md'), 'utf8')).toBe(concurrentBContent);
    // No git commit was created on failed rename.
    expect(gitIn(vault.path, ['rev-list', '--count', 'HEAD'])).toBe(commitsBefore);
    // Backlinks index cleanly reflects Target.md with both A.md and B.md pointing at it.
    const bl = t.app.pocket.notesLinks.getBacklinks(vault.id, 'Target.md');
    expect(bl.linkedCount).toBe(2);
    expect(bl.linked.map((g) => g.sourcePath).sort()).toEqual(['A.md', 'B.md']);

    // Direct service call also throws DocVersionConflictError cleanly.
    const orig2 = t.app.pocket.docWorkspaces.saveTextFile.bind(t.app.pocket.docWorkspaces);
    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      if (relPath === 'B.md') {
        writeVaultFile(vault.path, 'B.md', '# B\n\nSecond concurrent edit [[Target]].\n');
      }
      return orig2(wsId, relPath, content, baseVersion, actor, opts);
    };
    try {
      await expect(
        t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Renamed2.md'),
      ).rejects.toBeInstanceOf(DocVersionConflictError);
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = orig2;
    }
    expect(fs.existsSync(path.join(vault.path, 'Target.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Renamed2.md'))).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toBe(aBefore);
  });

  it('preserves Markdown link syntax, single-quoted titles containing ", and untouched alias links on rename', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'SyntaxVault', 'syntax-vault');
    writeVaultFile(
      vault.path,
      'Topics/Foo.md',
      '---\naliases: [Core Alias]\n---\n# Foo\n\n## Intro\nHello.\n',
    );
    writeVaultFile(
      vault.path,
      'Hub.md',
      [
        '# Hub',
        'Markdown custom label: [the doc](Topics/Foo.md)',
        'Markdown matching title: [Foo](Topics/Foo.md#Intro)',
        'Markdown angle brackets: [angled](<Topics/Foo.md>)',
        'Markdown extensionless: [noext](Topics/Foo)',
        `Markdown single-quoted title with double quotes: [quoted](Topics/Foo.md 'Say "hello"')`,
        `Markdown double-quoted title: [dbl](Topics/Foo.md "It's \\"fine\\"")`,
        'Wikilink: [[Foo]]',
        'Alias wikilink: [[Core Alias]]',
        '',
      ].join('\n'),
    );

    const hubBefore = fs.readFileSync(path.join(vault.path, 'Hub.md'), 'utf8');

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'Topics/Foo.md', toPath: 'Topics/Bar Baz.md' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as NoteRenameResponse;
    expect(body.totalLinkUpdates).toBe(7); // 6 markdown links + 1 wikilink; alias link left untouched!

    const hubAfter = fs.readFileSync(path.join(vault.path, 'Hub.md'), 'utf8');
    // Markdown links stay Markdown links and preserve user's visible label, angle brackets, and extensionless hrefs.
    expect(hubAfter).toContain('Markdown custom label: [the doc](Topics/Bar%20Baz.md)');
    expect(hubAfter).toContain('Markdown matching title: [Foo](Topics/Bar%20Baz.md#Intro)');
    expect(hubAfter).toContain('Markdown angle brackets: [angled](<Topics/Bar Baz.md>)');
    expect(hubAfter).toContain('Markdown extensionless: [noext](Topics/Bar%20Baz)');
    // Single-quoted title containing `"` stays valid single-quoted Markdown!
    expect(hubAfter).toContain(
      `Markdown single-quoted title with double quotes: [quoted](Topics/Bar%20Baz.md 'Say "hello"')`,
    );
    expect(hubAfter).toContain(`Markdown double-quoted title: [dbl](Topics/Bar%20Baz.md "It's \\"fine\\"")`);
    // Wikilink stays wikilink.
    expect(hubAfter).toContain('Wikilink: [[Bar Baz]]');
    // Alias link stays untouched and still resolves!
    expect(hubAfter).toContain('Alias wikilink: [[Core Alias]]');

    // Re-parsing the rewritten note parses every single link cleanly (including the single-quoted title).
    const reparsed = parseNoteContent(hubAfter);
    expect(reparsed.links).toHaveLength(8);
    const quotedLink = reparsed.links.find((l) => l.displayText === 'quoted');
    expect(quotedLink?.markdownTitle).toBe('Say "hello"');
    expect(quotedLink?.markdownTitleQuote).toBe("'");

    // Defensive escaping even if computeRewrittenLink is called directly without `markdownTitleQuote`.
    const directRewrite = computeRewrittenLink({
      link: { ...quotedLink!, markdownTitleQuote: undefined },
      oldTargetPath: 'Topics/Bar Baz.md',
      newTargetPath: 'Topics/Qux.md',
      newSourcePath: 'Hub.md',
      postRenameFiles: ['Hub.md', 'Topics/Qux.md'],
      newLinkFormat: 'shortest',
      matchedByAlias: false,
    });
    expect(directRewrite).toBe('[quoted](Topics/Qux.md "Say \\"hello\\"")');

    // All 8 inbound links still resolve as backlinks on `Topics/Bar Baz.md`.
    const bl = t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/Bar Baz.md');
    expect(bl.linkedCount).toBe(8);

    // Single undo restores everything verbatim.
    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(body.changeId)}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(undoRes.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(vault.path, 'Hub.md'), 'utf8')).toBe(hubBefore);
  });

  it('resolves Obsidian-relative wikilinks ([[../x]], [[./x]]) and rebases them on rename and folder move', async () => {
    // Pure unit checks for relative wikilink resolution.
    const files = ['Topics/Sibling.md', 'Topics/Sub/Child.md', 'Topics/Sub/Local.md', 'Other/Missing.md'];
    const idx = compileVaultResolutionIndex(files, new Map());
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: '../Sibling', heading: null, blockRef: null },
        'Topics/Sub/Child.md',
        idx,
      ),
    ).toEqual({ targetPath: 'Topics/Sibling.md', matchedByAlias: false });
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: './Local', heading: null, blockRef: null },
        'Topics/Sub/Child.md',
        idx,
      ),
    ).toEqual({ targetPath: 'Topics/Sub/Local.md', matchedByAlias: false });
    // Explicit `../Missing` must NOT fall back to `Other/Missing.md`.
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: '../Missing', heading: null, blockRef: null },
        'Topics/Sub/Child.md',
        idx,
      ),
    ).toBeNull();

    // End-to-end vault test with `newLinkFormat: 'relative'`.
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'RelWikiVault', 'rel-wiki-vault');
    writeVaultFile(
      vault.path,
      '.obsidian/app.json',
      JSON.stringify({ useMarkdownLinks: false, newLinkFormat: 'relative' }),
    );
    writeVaultFile(vault.path, 'Topics/Sibling.md', '# Sibling\n');
    writeVaultFile(vault.path, 'Topics/Sub/Local.md', '# Local\n');
    writeVaultFile(
      vault.path,
      'Topics/Sub/Child.md',
      '# Child\n\nUp: [[../Sibling#Top|Parent]] and local: [[./Local]].\n',
    );

    // 1. Backlinks resolve `[[../Sibling]]` and `[[./Local]]`.
    expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/Sibling.md').linkedCount).toBe(1);
    expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/Sub/Local.md').linkedCount).toBe(1);

    // 2. Rename `Topics/Sibling.md` -> `Topics/Renamed Sibling.md`: `[[../Sibling#Top|Parent]]` updates cleanly.
    const r1 = await t.app.pocket.notesLinks.executeRename(
      vault.id,
      'Topics/Sibling.md',
      'Topics/Renamed Sibling.md',
    );
    expect(r1.ok).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Sub/Child.md'), 'utf8')).toContain(
      'Up: [[../Renamed Sibling#Top|Parent]] and local: [[./Local]].',
    );

    // 3. Move `Topics/Sub/Child.md` -> `Archive/Deep/Child.md`: both relative wikilinks rebase!
    const childBeforeMove = fs.readFileSync(path.join(vault.path, 'Topics/Sub/Child.md'), 'utf8');
    const r2 = await t.app.pocket.notesLinks.executeRename(
      vault.id,
      'Topics/Sub/Child.md',
      'Archive/Deep/Child.md',
    );
    expect(r2.ok).toBe(true);
    const childMoved = fs.readFileSync(path.join(vault.path, 'Archive/Deep/Child.md'), 'utf8');
    expect(childMoved).toContain(
      'Up: [[../../Topics/Renamed Sibling#Top|Parent]] and local: [[../../Topics/Sub/Local]].',
    );

    // Backlinks still resolve after the move.
    expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/Renamed Sibling.md').linkedCount).toBe(1);
    expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Topics/Sub/Local.md').linkedCount).toBe(1);

    // 4. Single undo reverts the move and restores the original relative wikilinks.
    const undone = await t.app.pocket.notesLinks.undoChange(vault.id, r2.changeId);
    expect(undone.ok).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Sub/Child.md'), 'utf8')).toBe(childBeforeMove);
  });
});

describe('PA-193 re-review fixes: safe conflict-preserving rollback, undo occupancy guard, basename-collision scale, caching, truncation, cleanup', () => {
  it('preserves concurrent edits to already-rewritten notes, renamed files, and recreated old paths during rollback and surfaces changeId', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'SafeRollback', 'safe-rollback');

    // Case (a): Agent edits already-rewritten `A.md` before `B.md` conflicts.
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nLinks to [[Target]].\n');
    writeVaultFile(vault.path, 'B.md', '# B\n\nLinks to [[Target]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const agentEditToA = '# A\n\nAgent edited A mid-rename [[Renamed]] plus important new text.\n';
    const concurrentB = '# B\n\nConcurrent edit to B.\n';
    const origSave = t.app.pocket.docWorkspaces.saveTextFile.bind(t.app.pocket.docWorkspaces);
    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      if (relPath === 'B.md') {
        // Before B fails, simulate an agent edit landing on already-rewritten A.md.
        writeVaultFile(vault.path, 'A.md', agentEditToA);
        writeVaultFile(vault.path, 'B.md', concurrentB);
      }
      return origSave(wsId, relPath, content, baseVersion, actor, opts);
    };
    try {
      const res = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/rename`,
        headers: authHeaders(t.cookie),
        payload: { fromPath: 'Target.md', toPath: 'Renamed.md' },
      });
      expect(res.statusCode).toBe(409);
      const err = (res.json() as { error: Record<string, unknown> }).error;
      expect(err.code).toBe('rename_partial_rollback');
      expect(err.partiallyApplied).toBe(true);
      expect(typeof err.changeId).toBe('string');
      expect(err.rolledBackPaths).toEqual(['Target.md']);
      expect((err.skippedRollbackConflicts as Array<{ relPath: string }>).map((c) => c.relPath)).toEqual(['A.md']);
      expect(err.rollbackError).toBeNull();
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = origSave;
    }
    // Agent's edit to A.md was NOT overwritten; Target.md was safely restored!
    expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toBe(agentEditToA);
    expect(fs.existsSync(path.join(vault.path, 'Target.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Renamed.md'))).toBe(false);

    // Case (b): External edit to the renamed file `Renamed2.md` before `B.md` conflicts.
    writeVaultFile(vault.path, 'Target2.md', '# Target2\n');
    writeVaultFile(vault.path, 'A2.md', '# A2\n\nLinks to [[Target2]].\n');
    writeVaultFile(vault.path, 'B2.md', '# B2\n\nLinks to [[Target2]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    const a2Before = fs.readFileSync(path.join(vault.path, 'A2.md'), 'utf8');
    const externalEditToRenamed = '# Renamed2\n\nExternal edit while rename was mid-flight!\n';

    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      if (relPath === 'B2.md') {
        writeVaultFile(vault.path, 'Renamed2.md', externalEditToRenamed);
        writeVaultFile(vault.path, 'B2.md', '# B2\n\nConcurrent edit.\n');
      }
      return origSave(wsId, relPath, content, baseVersion, actor, opts);
    };
    try {
      const res = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/rename`,
        headers: authHeaders(t.cookie),
        payload: { fromPath: 'Target2.md', toPath: 'Renamed2.md' },
      });
      expect(res.statusCode).toBe(409);
      const err = (res.json() as { error: Record<string, unknown> }).error;
      expect(err.code).toBe('rename_partial_rollback');
      expect(err.partiallyApplied).toBe(true);
      expect(err.rolledBackPaths).toEqual(['A2.md']);
      expect((err.skippedRollbackConflicts as Array<{ relPath: string }>).map((c) => c.relPath)).toEqual(['Renamed2.md']);
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = origSave;
    }
    // External edit on Renamed2.md survived untouched, while A2.md rolled back cleanly!
    expect(fs.readFileSync(path.join(vault.path, 'Renamed2.md'), 'utf8')).toBe(externalEditToRenamed);
    expect(fs.readFileSync(path.join(vault.path, 'A2.md'), 'utf8')).toBe(a2Before);

    // Case (c): Someone recreates the old path `Target3.md` mid-rename before `B3.md` conflicts.
    writeVaultFile(vault.path, 'Target3.md', '# Target3 original\n');
    writeVaultFile(vault.path, 'A3.md', '# A3\n\nLinks to [[Target3]].\n');
    writeVaultFile(vault.path, 'B3.md', '# B3\n\nLinks to [[Target3]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    const a3Before = fs.readFileSync(path.join(vault.path, 'A3.md'), 'utf8');
    const brandNewTarget3 = '# Brand new unversioned Target3 created mid-rename!\n';

    let partialChangeId = '';
    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      if (relPath === 'B3.md') {
        writeVaultFile(vault.path, 'Target3.md', brandNewTarget3);
        writeVaultFile(vault.path, 'B3.md', '# B3\n\nConcurrent edit.\n');
      }
      return origSave(wsId, relPath, content, baseVersion, actor, opts);
    };
    try {
      const res = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/rename`,
        headers: authHeaders(t.cookie),
        payload: { fromPath: 'Target3.md', toPath: 'Renamed3.md' },
      });
      expect(res.statusCode).toBe(409);
      const err = (res.json() as { error: Record<string, unknown> }).error;
      expect(err.code).toBe('rename_partial_rollback');
      expect(err.partiallyApplied).toBe(true);
      partialChangeId = String(err.changeId);
      expect(err.rolledBackPaths).toEqual(['A3.md']);
      expect((err.skippedRollbackConflicts as Array<{ relPath: string }>).map((c) => c.relPath)).toEqual(['Target3.md']);
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = origSave;
    }
    // Newly created unversioned `Target3.md` was NEVER overwritten; `Renamed3.md` stays on disk; `A3.md` rolled back!
    expect(fs.readFileSync(path.join(vault.path, 'Target3.md'), 'utf8')).toBe(brandNewTarget3);
    expect(fs.readFileSync(path.join(vault.path, 'Renamed3.md'), 'utf8')).toBe('# Target3 original\n');
    expect(fs.readFileSync(path.join(vault.path, 'A3.md'), 'utf8')).toBe(a3Before);

    // After the user removes the blocking Target3.md, follow-up Undo with the returned `changeId` succeeds cleanly!
    fs.rmSync(path.join(vault.path, 'Target3.md'));
    const followUpUndo = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(partialChangeId)}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(followUpUndo.statusCode).toBe(200);
    const followUpBody = followUpUndo.json() as UndoVaultChangeResponse;
    expect(followUpBody.ok).toBe(true);
    expect(followUpBody.skippedConflicts).toEqual([]);
    expect(fs.readFileSync(path.join(vault.path, 'Target3.md'), 'utf8')).toBe('# Target3 original\n');
    expect(fs.existsSync(path.join(vault.path, 'Renamed3.md'))).toBe(false);
  });

  it('refuses plain Undo when a new file occupies the original path, and snapshots it into version history when confirmed', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'UndoOccupied', 'undo-occupied');
    writeVaultFile(vault.path, 'Original.md', '# Original content\n');
    writeVaultFile(vault.path, 'Ref.md', '# Ref\n\nSee [[Original]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const renamed = await t.app.pocket.notesLinks.executeRename(vault.id, 'Original.md', 'Moved.md');
    expect(renamed.ok).toBe(true);

    // Create a brand-new unversioned file at `Original.md`.
    const newUnversioned = '# Brand new file written at Original.md\n';
    writeVaultFile(vault.path, 'Original.md', newUnversioned);

    // Default Undo refuses to overwrite `Original.md` and leaves both files untouched.
    const refused = await t.app.pocket.notesLinks.undoChange(vault.id, renamed.changeId);
    expect(refused.ok).toBe(false);
    expect(refused.skippedConflicts.some((c) => c.relPath === 'Original.md')).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, 'Original.md'), 'utf8')).toBe(newUnversioned);
    expect(fs.readFileSync(path.join(vault.path, 'Moved.md'), 'utf8')).toBe('# Original content\n');

    // Confirmed Undo restores Original.md AND snapshots the displaced file into version history so nothing is lost!
    const confirmed = await t.app.pocket.notesLinks.undoChange(vault.id, renamed.changeId, {
      confirmConflicts: true,
    });
    expect(confirmed.ok).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, 'Original.md'), 'utf8')).toBe('# Original content\n');
    expect(fs.existsSync(path.join(vault.path, 'Moved.md'))).toBe(false);

    // Verify a version snapshot of the displaced file exists in `doc_file_versions` and its blob is on disk.
    const versionsResp = t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'Original.md');
    const displacedSnapshot = versionsResp.versions.find((v) => v.summary.includes('Pre-undo snapshot'));
    expect(displacedSnapshot).toBeDefined();
    const displacedBlob = t.app.pocket.docWorkspaces.readVersionBlob(vault.id, displacedSnapshot!.id);
    expect(fs.readFileSync(displacedBlob.blobPath, 'utf8')).toBe(newUnversioned);
  });

  it('surfaces changeId and partiallyApplied when rollback itself throws, allowing subsequent undo once recovered', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'FailedRollback', 'failed-rollback');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\n[[Target]]\n');
    writeVaultFile(vault.path, 'B.md', '# B\n\n[[Target]]\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    const aBefore = fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8');

    const origSave = t.app.pocket.docWorkspaces.saveTextFile.bind(t.app.pocket.docWorkspaces);
    const origUndo = t.app.pocket.docWorkspaces.undoWorkspaceChange.bind(t.app.pocket.docWorkspaces);
    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      if (relPath === 'B.md') {
        writeVaultFile(vault.path, 'B.md', '# B\n\nConcurrent edit [[Target]].\n');
      }
      return origSave(wsId, relPath, content, baseVersion, actor, opts);
    };
    t.app.pocket.docWorkspaces.undoWorkspaceChange = async () => {
      throw new Error('Simulated version store temporarily unavailable');
    };

    let returnedChangeId = '';
    try {
      const res = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/rename`,
        headers: authHeaders(t.cookie),
        payload: { fromPath: 'Target.md', toPath: 'Renamed.md' },
      });
      expect(res.statusCode).toBe(409);
      const err = (res.json() as { error: Record<string, unknown> }).error;
      expect(err.code).toBe('rename_partial_rollback');
      expect(err.partiallyApplied).toBe(true);
      expect(typeof err.changeId).toBe('string');
      expect(err.rollbackError).toContain('Simulated version store temporarily unavailable');
      returnedChangeId = String(err.changeId);
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = origSave;
      t.app.pocket.docWorkspaces.undoWorkspaceChange = origUndo;
    }

    // Half-applied rename can still be undone cleanly using the returned `changeId`!
    expect(fs.existsSync(path.join(vault.path, 'Renamed.md'))).toBe(true);
    const undoRes = await t.app.pocket.notesLinks.undoChange(vault.id, returnedChangeId);
    expect(undoRes.ok).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Target.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Renamed.md'))).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toBe(aBefore);
  });

  it('resolves 50,000 lookups over 5,000 colliding index.md basenames in O(sourceDepth) with exact tie-breaking', () => {
    const files = Array.from({ length: 5_000 }, (_, i) => `Dir${Math.floor(i / 50)}/Sub${i % 50}/index.md`);
    // Also include a deeper descendant and a root-level tie-break edge case.
    files.push('Dir0/Sub0/Deep/index.md', 'Dir0/Sub0/Deep/Deeper/index.md', 'A/Index.md', 'A/index.md');

    const t0 = performance.now();
    const compiled = compileVaultResolutionIndex(files, new Map());

    let sameFolderHits = 0;
    let ancestorHits = 0;
    for (let i = 0; i < 50_000; i++) {
      const f = files[i % 5_000]!;
      const src =
        i % 2 === 0
          ? f.replace('index.md', 'note.md')
          : `Dir${Math.floor((i % 5_000) / 50)}/OtherSub/note.md`;
      const hit = resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'index', heading: null, blockRef: null },
        src,
        compiled,
      );
      expect(hit).not.toBeNull();
      if (i % 2 === 0) {
        if (hit!.targetPath === f) sameFolderHits++;
      } else if (hit!.targetPath.startsWith(`Dir${Math.floor((i % 5_000) / 50)}/`)) {
        ancestorHits++;
      }
    }
    const elapsedMs = performance.now() - t0;
    expect(sameFolderHits).toBe(25_000);
    expect(ancestorHits).toBe(25_000);
    expect(elapsedMs, `50,000 colliding basename lookups took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(1_500);

    // Verify exact tie-breaking: descendant under sourceDir beats sibling under parent; exactCase wins in same folder.
    const descIdx = compileVaultResolutionIndex(
      ['a/b/c/sub/index.md', 'a/b/index.md', 'a/Index.md', 'a/index.md'],
      new Map(),
    );
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'index', heading: null, blockRef: null },
        'a/b/c/note.md',
        descIdx,
      ),
    ).toEqual({ targetPath: 'a/b/c/sub/index.md', matchedByAlias: false });
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'Index', heading: null, blockRef: null },
        'a/other.md',
        descIdx,
      ),
    ).toEqual({ targetPath: 'a/Index.md', matchedByAlias: false });
  });

  it('caches vault file list & resolution index across saves and watched backlinks, handles truncated walks, and clears cache on vault removal', async () => {
    t = await createTestAppWithNotes({ enableWatchers: true, debounceMs: 40, maxWaitMs: 120 });
    const vault = await createVault(t, 'CacheVault', 'cache-vault');
    writeVaultFile(vault.path, 'Alpha.md', '# Alpha\n');
    writeVaultFile(vault.path, 'Beta.md', '# Beta\n\nSee [[Alpha]].\n');
    writeVaultFile(vault.path, 'Folder/DeepNote.md', '# DeepNote\n');
    writeVaultFile(vault.path, 'Linker.md', '# Linker\n\nRef [Deep](Folder/DeepNote.md).\n');
    await t.app.pocket.docWorkspaces.rescanAndRetryWatcher(vault.id);
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    // 1. With live watcher active, editing an existing note with links and reading backlinks
    //    both perform ZERO disk walks and ZERO resolution index rebuilds.
    const betaRead = await t.app.pocket.notesVaults.readNote(vault.id, 'Beta.md');
    t.app.pocket.notesLinks.resetStats();
    await t.app.pocket.notesVaults.saveNote(vault.id, 'Beta.md', '# Beta\n\nUpdated link [[Alpha]].\n', betaRead.version);
    expect(t.app.pocket.notesLinks.stats.diskWalks).toBe(0);
    expect(t.app.pocket.notesLinks.stats.indexBuilds).toBe(0);

    const bl = t.app.pocket.notesLinks.getBacklinks(vault.id, 'Alpha.md');
    expect(bl.linkedCount).toBe(1);
    expect(t.app.pocket.notesLinks.stats.diskWalks).toBe(0);

    // 2. Truncated walk guard: simulate a truncated vault walk omitting `Folder/DeepNote.md`.
    //    `ensureVaultIndexed` must NOT prune `Folder/DeepNote.md`, and renaming `Folder` -> `MovedFolder`
    //    must still discover `Folder/DeepNote.md` and rewrite `Linker.md`!
    const origListDisk = t.app.pocket.docWorkspaces.listWorkspaceDiskFiles.bind(t.app.pocket.docWorkspaces);
    t.app.pocket.docWorkspaces.listWorkspaceDiskFiles = (wsId) => {
      const full = origListDisk(wsId);
      return {
        ...full,
        items: full.items.filter((it) => it.relPath !== 'Folder/DeepNote.md'),
        truncated: true,
      };
    };
    try {
      t.app.pocket.notesLinks.ensureVaultIndexed(vault.id, { forceDiskWalk: true });
      // `Folder/DeepNote.md` was NOT pruned from the index despite being omitted by the truncated walk!
      expect(t.app.pocket.notesLinks.getBacklinks(vault.id, 'Folder/DeepNote.md').linkedCount).toBe(1);

      // Folder rename still discovers `Folder/DeepNote.md` via `listSubtreeDiskFiles` and updates `Linker.md`!
      const folderRename = await t.app.pocket.notesLinks.executeRename(vault.id, 'Folder', 'MovedFolder');
      expect(folderRename.ok).toBe(true);
      expect(folderRename.movedFileCount).toBe(1);
      expect(folderRename.updatedNotePaths).toEqual(['Linker.md']);
      expect(fs.existsSync(path.join(vault.path, 'MovedFolder/DeepNote.md'))).toBe(true);
      expect(fs.readFileSync(path.join(vault.path, 'Linker.md'), 'utf8')).toContain('[Deep](MovedFolder/DeepNote.md)');
    } finally {
      t.app.pocket.docWorkspaces.listWorkspaceDiskFiles = origListDisk;
    }

    // 3. Removing a vault clears all per-vault in-memory caches (`resolvedVaults`, `knownNonMdFiles`, etc.).
    expect(t.app.pocket.notesLinks.hasVaultCache(vault.id)).toBe(true);
    const delRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(delRes.statusCode).toBe(204);
    expect(t.app.pocket.notesLinks.hasVaultCache(vault.id)).toBe(false);
  });
});

describe('PA-193 round-3 review fixes: partial Phase-2 undo retry, per-file lock + sync recheck, folder .gitignore, .MD tie-breaking', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('keeps changeId retryable and reports actually restored rolledBackPaths when Phase 2 throws mid-way on a missing blob', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'MidPhase2Fail', 'mid-phase2-fail');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nLink [[Target]].\n');
    writeVaultFile(vault.path, 'B.md', '# B\n\nLink [[Target]].\n');
    writeVaultFile(vault.path, 'C.md', '# C\n\nLink [[Target]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const bBefore = fs.readFileSync(path.join(vault.path, 'B.md'), 'utf8');
    const bOrigVersion = (await t.app.pocket.notesVaults.readNote(vault.id, 'B.md')).version;
    const bBlobPath = t.app.pocket.docWorkspaces.versionBlobPath(vault.id, bOrigVersion);

    let savedMissingBlobBytes: Buffer | null = null;
    const origSave = t.app.pocket.docWorkspaces.saveTextFile.bind(t.app.pocket.docWorkspaces);
    t.app.pocket.docWorkspaces.saveTextFile = async (wsId, relPath, content, baseVersion, actor, opts) => {
      if (wsId === vault.id && relPath === 'C.md') {
        // Right before C.md fails (triggering rollback of Target.md, A.md, and B.md),
        // remove B.md's pre-change version blob so Phase 2 throws on track #3 AFTER
        // restoring Target.md and A.md!
        savedMissingBlobBytes = fs.readFileSync(bBlobPath);
        fs.rmSync(bBlobPath, { force: true });
        throw new DocVersionConflictError('Simulated mid-way conflict on C.md');
      }
      return origSave(wsId, relPath, content, baseVersion, actor, opts);
    };

    let partialChangeId = '';
    try {
      const res = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/rename`,
        headers: authHeaders(t.cookie),
        payload: { fromPath: 'Target.md', toPath: 'Renamed.md', updateLinks: true },
      });
      expect(res.statusCode).toBe(409);
      const body = res.json<{
        error: {
          code: string;
          changeId: string;
          partiallyApplied: boolean;
          rolledBackPaths: string[];
          rollbackError: string | null;
        };
      }>();
      expect(body.error.code).toBe('rename_partial_rollback');
      expect(body.error.partiallyApplied).toBe(true);
      expect(body.error.changeId).toMatch(/^rename_/);
      expect(body.error.rollbackError).toMatch(/missing on disk/i);
      // Must report the tracks actually restored BEFORE track #3 threw (NOT `[]`!).
      expect(body.error.rolledBackPaths).toContain('Target.md');
      expect(body.error.rolledBackPaths).toContain('A.md');
      expect(body.error.rolledBackPaths).not.toContain('B.md');
      partialChangeId = body.error.changeId;
    } finally {
      t.app.pocket.docWorkspaces.saveTextFile = origSave;
    }

    // Track 1 (`Target.md`) and Track 2 (`A.md`) were restored; Track 3 (`B.md`) still has `[[Renamed]]`.
    expect(fs.existsSync(path.join(vault.path, 'Target.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Renamed.md'))).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toContain('[[Target]]');
    expect(fs.readFileSync(path.join(vault.path, 'B.md'), 'utf8')).toContain('[[Renamed]]');
    // Crucial: the undo handle is NOT bricked (`isTurnUndone` stays false).
    expect(t.app.pocket.docWorkspaces.isTurnUndone(partialChangeId, vault.id)).toBe(false);

    // Restore the missing blob and retry Undo via HTTP — resumes remaining track (`B.md`) cleanly!
    expect(savedMissingBlobBytes).not.toBeNull();
    fs.writeFileSync(bBlobPath, savedMissingBlobBytes!);

    const retryRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${partialChangeId}/undo`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(retryRes.statusCode).toBe(200);
    const retryBody = retryRes.json<UndoVaultChangeResponse>();
    expect(retryBody.ok).toBe(true);
    expect(retryBody.restoredPaths).toEqual(['B.md']);
    expect(retryBody.skippedConflicts).toEqual([]);
    expect(fs.readFileSync(path.join(vault.path, 'B.md'), 'utf8')).toBe(bBefore);
    expect(t.app.pocket.docWorkspaces.isTurnUndone(partialChangeId, vault.id)).toBe(true);

    // Subsequent duplicate Undo now sees finalized `undo:<changeId>` and is a clean no-op.
    const dupRes = await t.app.pocket.notesLinks.undoChange(vault.id, partialChangeId);
    expect(dupRes.ok).toBe(false);
    expect(dupRes.restoredPaths).toEqual([]);

    // Also verify direct `undoWorkspaceChange` throws `DocWorkspacePartialUndoError` with restoredPaths and retries cleanly.
    const secondRename = await t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Renamed2.md');
    expect(secondRename.ok).toBe(true);
    const savedBlob2 = fs.readFileSync(bBlobPath);
    fs.rmSync(bBlobPath, { force: true });
    let caughtErr: unknown = null;
    try {
      await t.app.pocket.docWorkspaces.undoWorkspaceChange(vault.id, secondRename.changeId);
    } catch (e) {
      caughtErr = e;
    }
    expect(caughtErr).toBeInstanceOf(DocWorkspacePartialUndoError);
    const partialErr = caughtErr as DocWorkspacePartialUndoError;
    expect(partialErr.restoredPaths).toContain('Target.md');
    expect(partialErr.restoredPaths).toContain('A.md');
    expect(t.app.pocket.docWorkspaces.isTurnUndone(secondRename.changeId, vault.id)).toBe(false);

    fs.writeFileSync(bBlobPath, savedBlob2);
    const finished = await t.app.pocket.notesLinks.undoChange(vault.id, secondRename.changeId);
    expect(finished.ok).toBe(true);
    expect(finished.restoredPaths).toEqual(['B.md', 'C.md']);
    expect(fs.readFileSync(path.join(vault.path, 'B.md'), 'utf8')).toBe(bBefore);
  });

  it('guards undoWorkspaceChange against concurrent edits and recreated original paths in the Phase-1-to-Phase-2 window', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'UndoRaceGuard', 'undo-race-guard');
    writeVaultFile(vault.path, 'Target.md', '# Target original\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nLink [[Target]].\n');
    writeVaultFile(vault.path, 'B.md', '# B\n\nLink [[Target]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const renamed = await t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Moved.md');
    expect(renamed.ok).toBe(true);

    // (a) Simulate an external edit to B.md AND an unversioned file recreated at Target.md
    //     right after Phase 1 checks `ensureFileFresh` (the exact window between Phase 1 and Phase 2).
    const origEnsureFresh = t.app.pocket.docWorkspaces.ensureFileFresh.bind(t.app.pocket.docWorkspaces);
    const concurrentBEdit = '# B\n\nConcurrent edit during undo window!\n';
    const recreatedTarget = '# Brand new unversioned Target created mid-undo!\n';
    let injectedRace = false;

    t.app.pocket.docWorkspaces.ensureFileFresh = async (wsId, relPath, opts) => {
      const out = await origEnsureFresh(wsId, relPath, opts);
      // Fire right after Phase 1 finishes checking the last file (`B.md`) and before Phase 2 starts.
      if (!injectedRace && wsId === vault.id && relPath === 'B.md' && !opts?.suppressExternalVersion) {
        injectedRace = true;
        writeVaultFile(vault.path, 'B.md', concurrentBEdit);
        writeVaultFile(vault.path, 'Target.md', recreatedTarget);
      }
      return out;
    };

    try {
      const undoPass1 = await t.app.pocket.docWorkspaces.undoWorkspaceChange(vault.id, renamed.changeId, {
        confirmConflicts: false,
      });
      expect(injectedRace).toBe(true);
      expect(undoPass1.ok).toBe(false);
      // A.md was unaffected and restored; both B.md (concurrently edited) and Target.md (recreated) were spared!
      expect(undoPass1.restoredPaths).toEqual(['A.md']);
      const skippedRels = undoPass1.skippedConflicts.map((c) => c.relPath);
      expect(skippedRels).toContain('B.md');
      expect(skippedRels).toContain('Target.md');
      expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toContain('[[Target]]');
      expect(fs.readFileSync(path.join(vault.path, 'B.md'), 'utf8')).toBe(concurrentBEdit);
      expect(fs.readFileSync(path.join(vault.path, 'Target.md'), 'utf8')).toBe(recreatedTarget);
      expect(fs.existsSync(path.join(vault.path, 'Moved.md'))).toBe(true);
      expect(t.app.pocket.docWorkspaces.isTurnUndone(renamed.changeId, vault.id)).toBe(false);
    } finally {
      t.app.pocket.docWorkspaces.ensureFileFresh = origEnsureFresh;
    }

    // (b) Now simulate `Target.md` being recreated AGAIN right before Phase 2 under `confirmConflicts: true`:
    //     Phase 2 must snapshot the newly recreated file into `doc_file_versions` before `renameSync`!
    fs.rmSync(path.join(vault.path, 'Target.md'), { force: true });
    const recreatedOnConfirmed = '# Recreated right before confirmed Phase 2 renameSync!\n';
    let injectedConfirmedRace = false;

    t.app.pocket.docWorkspaces.ensureFileFresh = async (wsId, relPath, opts) => {
      const out = await origEnsureFresh(wsId, relPath, opts);
      if (!injectedConfirmedRace && wsId === vault.id && relPath === 'B.md' && !opts?.suppressExternalVersion) {
        injectedConfirmedRace = true;
        writeVaultFile(vault.path, 'Target.md', recreatedOnConfirmed);
      }
      return out;
    };

    try {
      const confirmed = await t.app.pocket.docWorkspaces.undoWorkspaceChange(vault.id, renamed.changeId, {
        confirmConflicts: true,
      });
      expect(injectedConfirmedRace).toBe(true);
      expect(confirmed.ok).toBe(true);
      expect(confirmed.skippedConflicts).toEqual([]);
      expect(confirmed.restoredPaths).toContain('Target.md');
      expect(confirmed.restoredPaths).toContain('B.md');
      expect(fs.readFileSync(path.join(vault.path, 'Target.md'), 'utf8')).toBe('# Target original\n');
      expect(fs.existsSync(path.join(vault.path, 'Moved.md'))).toBe(false);

      // Verify the file recreated mid-undo was snapshotted into version history before overwrite!
      const versionsResp = t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'Target.md');
      const displacedSnapshot = versionsResp.versions.find((v) => v.summary.includes('Pre-undo snapshot'));
      expect(displacedSnapshot).toBeDefined();
      const blob = t.app.pocket.docWorkspaces.readVersionBlob(vault.id, displacedSnapshot!.id);
      expect(fs.readFileSync(blob.blobPath, 'utf8')).toBe(recreatedOnConfirmed);
    } finally {
      t.app.pocket.docWorkspaces.ensureFileFresh = origEnsureFresh;
    }

    // (c) Verify in-process per-file lock serialization (`withFileMutationLock` vs `undoWorkspaceChange`).
    const renamed2 = await t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Moved2.md');
    expect(renamed2.ok).toBe(true);
    const bAbsPath = path.join(vault.path, 'B.md');
    const bAfterRename = fs.readFileSync(bAbsPath, 'utf8');
    const events: string[] = [];

    let releaseLockHolder!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLockHolder = resolve;
    });
    let markLockAcquired!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      markLockAcquired = resolve;
    });

    const agentEditPromise = t.app.pocket.docWorkspaces.withFileMutationLock(bAbsPath, vault.id, async () => {
      events.push('agent-start');
      markLockAcquired();
      await lockHeld;
      writeVaultFile(vault.path, 'B.md', `${bAfterRename}\nAgent appended line.\n`);
      events.push('agent-done');
    });

    await lockAcquired;
    const undoPromise = t.app.pocket.docWorkspaces
      .undoWorkspaceChange(vault.id, renamed2.changeId, { confirmConflicts: false })
      .then((res) => {
        events.push('undo-done');
        return res;
      });

    // Give undo a tick to queue behind `withFileLocks` before releasing the agent edit lock.
    await new Promise((r) => setTimeout(r, 25));
    expect(events).toEqual(['agent-start']);
    releaseLockHolder();

    const [, undoResult] = await Promise.all([agentEditPromise, undoPromise]);
    expect(events).toEqual(['agent-start', 'agent-done', 'undo-done']);
    // Because undo waited on the per-file lock, it observed the agent's edit and refused to overwrite B.md!
    expect(undoResult.ok).toBe(false);
    expect(undoResult.skippedConflicts.some((c) => c.relPath === 'B.md')).toBe(true);
    expect(fs.readFileSync(bAbsPath, 'utf8')).toContain('Agent appended line.');
  });

  it('refuses folder rename and preview onto folder-only .gitignore rules (touches PA-192)', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'GitignoreFolderRename', 'gitignore-folder-rename');
    writeVaultFile(vault.path, '.gitignore', 'ignored-dir/\nArchive/secret-sub/\n');
    writeVaultFile(vault.path, 'NormalDir/Note.md', '# Inside NormalDir\n');
    writeVaultFile(vault.path, 'NormalDir/secret-sub/Hidden.md', '# Nested\n');
    writeVaultFile(vault.path, 'Index.md', '# Index\n\nSee [[Note]].\n');
    gitIn(vault.path, ['add', '-A']);
    gitIn(vault.path, ['commit', '-m', 'Initial commit']);
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    // 1. Both preview AND execute must refuse renaming `NormalDir` -> `ignored-dir` (folder-only `.gitignore` rule).
    const previewRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename/preview`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'NormalDir', toPath: 'ignored-dir' },
    });
    expect(previewRes.statusCode).toBe(400);
    expect(previewRes.json<{ error: { message: string } }>().error.message).toMatch(/ignored vault path/i);

    const renameRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'NormalDir', toPath: 'ignored-dir', updateLinks: true },
    });
    expect(renameRes.statusCode).toBe(400);
    expect(renameRes.json<{ error: { message: string } }>().error.message).toMatch(/ignored vault path/i);

    // 2. Nested folder-only rule (`Archive/secret-sub/`): renaming `NormalDir` -> `Archive` must ALSO be refused
    //    because `NormalDir/secret-sub/Hidden.md` would land inside an ignored directory!
    const nestedPreview = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename/preview`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'NormalDir', toPath: 'Archive' },
    });
    expect(nestedPreview.statusCode).toBe(400);

    const nestedRename = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: { fromPath: 'NormalDir', toPath: 'Archive', updateLinks: true },
    });
    expect(nestedRename.statusCode).toBe(400);

    // Original folder and note remain completely intact and readable.
    expect(fs.existsSync(path.join(vault.path, 'NormalDir/Note.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'ignored-dir'))).toBe(false);
    expect(fs.existsSync(path.join(vault.path, 'Archive'))).toBe(false);
  });

  it('preserves uppercase .MD basename tie-breaking parity for [[index.md]]', () => {
    const files = ['a/index.MD', 'aa/index.md', 'b/index.md', 'a/b/index.md', 'other/note.md'];
    const index = compileVaultResolutionIndex(files, new Map());

    // Equal depth (`a/index.MD` vs `aa/index.md` vs `b/index.md`): both stem `'index'` and
    // basename `'index.md'` are exact-case matches, so the lexicographically earlier / shorter-path
    // `a/index.MD` wins over `aa/index.md` and `b/index.md` (matching pre-bucket `pickBestPath`).
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'index.md', heading: null, blockRef: null },
        'other/note.md',
        index,
      )?.targetPath,
    ).toBe('a/index.MD');

    // Shallower depth `index.MD` at root beats deeper `sub/index.md`.
    const rootIndex = compileVaultResolutionIndex(['index.MD', 'sub/index.md', 'other/note.md'], new Map());
    expect(
      resolveObsidianLinkTarget(
        { syntax: 'wikilink', rawTarget: 'index.md', heading: null, blockRef: null },
        'other/note.md',
        rootIndex,
      )?.targetPath,
    ).toBe('index.MD');
  });
});

describe('PA-193 round-4 review fixes: partial undo full git commit + error index refresh, canonical nested-workspace locks, route locking', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('commits all restored tracks on partial undo -> force undo (leaving clean git status) and refreshes index on thrown partial undo', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'PartialUndoGit', 'partial-undo-git');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nSee [[Target]].\n');
    writeVaultFile(vault.path, 'B.md', '# B\n\nSee [[Target]].\n');
    gitIn(vault.path, ['add', '-A']);
    gitIn(vault.path, ['commit', '-m', 'Initial notes']);
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    // 1. Execute rename (creates 1 git commit with Moved.md, A.md, B.md).
    const renamed = await t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Moved.md');
    expect(renamed.ok).toBe(true);
    expect(renamed.commitSha).toBeTruthy();
    expect(gitIn(vault.path, ['status', '--porcelain']).trim()).toBe('');

    // 2. Externally edit B.md so plain Undo restores Target.md + A.md and skips B.md.
    writeVaultFile(vault.path, 'B.md', '# B\n\nSee [[Moved]] — external edit.\n');

    const pass1 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${renamed.changeId}/undo`,
      headers: authHeaders(t.cookie),
      payload: { confirmConflicts: false },
    });
    expect(pass1.statusCode).toBe(200);
    const body1 = pass1.json<UndoVaultChangeResponse>();
    expect(body1.ok).toBe(false);
    expect(body1.commitSha).toBeNull();
    expect(body1.restoredPaths).toContain('Target.md');
    expect(body1.restoredPaths).toContain('A.md');
    expect(body1.skippedConflicts.map((c) => c.relPath)).toEqual(['B.md']);

    // 3. Force undo finishes B.md and MUST commit ALL tracks (Target.md, Moved.md, A.md, B.md)
    //    in one clean revert commit, leaving `git status --porcelain` completely empty!
    const pass2 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${renamed.changeId}/undo`,
      headers: authHeaders(t.cookie),
      payload: { confirmConflicts: true },
    });
    expect(pass2.statusCode).toBe(200);
    const body2 = pass2.json<UndoVaultChangeResponse>();
    expect(body2.ok).toBe(true);
    expect(body2.restoredPaths).toEqual(['B.md']);
    expect(body2.skippedConflicts).toEqual([]);
    expect(body2.commitSha).toBeTruthy();
    expect(gitIn(vault.path, ['status', '--porcelain']).trim()).toBe('');
    expect(gitIn(vault.path, ['log', '-1', '--pretty=%s']).trim()).toBe('Undo vault rename (3 files restored)');

    // 4. Thrown `DocWorkspacePartialUndoError` in `undoChange` must STILL refresh the derived
    //    link index for already-restored tracks, and retrying after fixing the blob must commit
    //    every track cleanly with an empty `git status`.
    const bOrigVersion = (await t.app.pocket.notesVaults.readNote(vault.id, 'B.md')).version;
    const bBlobPath = t.app.pocket.docWorkspaces.versionBlobPath(vault.id, bOrigVersion);
    const renamed2 = await t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Moved2.md');
    expect(renamed2.ok).toBe(true);
    expect(gitIn(vault.path, ['status', '--porcelain']).trim()).toBe('');

    const savedBlob = fs.readFileSync(bBlobPath);
    fs.rmSync(bBlobPath, { force: true });
    await expect(t.app.pocket.notesLinks.undoChange(vault.id, renamed2.changeId)).rejects.toThrow(
      DocWorkspacePartialUndoError,
    );
    // Index was refreshed in `finally` even though undoChange threw!
    const blMid = t.app.pocket.notesLinks.getBacklinks(vault.id, 'Target.md');
    expect(blMid.linked.some((g) => g.sourcePath === 'A.md')).toBe(true);

    // Restore missing blob and retry: commits ALL tracks cleanly, zero unstaged changes left.
    fs.writeFileSync(bBlobPath, savedBlob);
    const retryDone = await t.app.pocket.notesLinks.undoChange(vault.id, renamed2.changeId);
    expect(retryDone.ok).toBe(true);
    expect(retryDone.commitSha).toBeTruthy();
    expect(gitIn(vault.path, ['status', '--porcelain']).trim()).toBe('');
  });

  it('serializes per-file locks by canonical physical path across nested workspaces and doc-workspace delete/rename routes', async () => {
    t = await createTestAppWithNotes();
    // Register a parent doc workspace at `t.workspaceRoot` and a nested Notes vault inside it.
    const parentWs = t.app.pocket.docWorkspaces.create({
      name: 'ParentDocs',
      path: t.workspaceRoot,
      kind: 'docs',
    });
    const vault = await createVault(t, 'NestedVault', 'nested-vault');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nLink [[Target]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const renamed = await t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Moved.md');
    expect(renamed.ok).toBe(true);

    // Hold lock on `A.md` using the PARENT workspace ID while `undoWorkspaceChange` locks via the NESTED vault ID!
    const aAbsPath = path.join(vault.path, 'A.md');
    const aAfterRename = fs.readFileSync(aAbsPath, 'utf8');
    const events: string[] = [];
    let releaseParentLock!: () => void;
    const parentHold = new Promise<void>((resolve) => {
      releaseParentLock = resolve;
    });
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });

    const parentEditPromise = t.app.pocket.docWorkspaces.withFileMutationLock(
      aAbsPath,
      parentWs.id,
      async () => {
        events.push('parent-lock-start');
        markAcquired();
        await parentHold;
        writeVaultFile(vault.path, 'A.md', `${aAfterRename}\nParent-workspace edit.\n`);
        events.push('parent-lock-done');
      },
    );

    await acquired;
    const undoPromise = t.app.pocket.docWorkspaces
      .undoWorkspaceChange(vault.id, renamed.changeId, { confirmConflicts: false })
      .then((res) => {
        events.push('nested-undo-done');
        return res;
      });

    await new Promise((r) => setTimeout(r, 25));
    // Nested undo MUST wait for parent workspace's lock on the exact same physical file!
    expect(events).toEqual(['parent-lock-start']);
    releaseParentLock();

    const [, undoRes] = await Promise.all([parentEditPromise, undoPromise]);
    expect(events).toEqual(['parent-lock-start', 'parent-lock-done', 'nested-undo-done']);
    expect(undoRes.ok).toBe(false);
    expect(undoRes.skippedConflicts.some((c) => c.relPath === 'A.md')).toBe(true);
    expect(fs.readFileSync(aAbsPath, 'utf8')).toContain('Parent-workspace edit.');

    // Also verify generic `/api/doc-workspaces/:id/files` DELETE route waits behind `withFileMutationLock`.
    writeVaultFile(vault.path, 'DeleteMe.md', '# Delete me\n');
    const delAbsPath = path.join(vault.path, 'DeleteMe.md');
    const delEvents: string[] = [];
    let releaseDelHold!: () => void;
    const delHold = new Promise<void>((resolve) => {
      releaseDelHold = resolve;
    });
    let markDelAcq!: () => void;
    const delAcq = new Promise<void>((resolve) => {
      markDelAcq = resolve;
    });

    const holdPromise = t.app.pocket.docWorkspaces.withFileMutationLock(delAbsPath, vault.id, async () => {
      delEvents.push('hold-start');
      markDelAcq();
      await delHold;
      delEvents.push('hold-done');
    });

    await delAcq;
    const deleteRoutePromise = t.app
      .inject({
        method: 'DELETE',
        url: `/api/doc-workspaces/${vault.id}/files?path=${encodeURIComponent('DeleteMe.md')}`,
        headers: authHeaders(t.cookie),
      })
      .then((res) => {
        delEvents.push('delete-done');
        return res;
      });

    await new Promise((r) => setTimeout(r, 25));
    expect(delEvents).toEqual(['hold-start']);
    releaseDelHold();

    const [, delRes] = await Promise.all([holdPromise, deleteRoutePromise]);
    expect(delEvents).toEqual(['hold-start', 'hold-done', 'delete-done']);
    expect(delRes.statusCode).toBe(200);
    expect(fs.existsSync(delAbsPath)).toBe(false);
  });
});

describe('PA-193 round-5 review fixes: executeRename/uploadFile/restoreVersion/undoTurn per-file locking & displaced snapshot dedup', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('serializes executeRename behind an active per-file mutation lock so Target edits are never split across two files', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'RenameLockOrder', 'rename-lock-order');
    writeVaultFile(vault.path, 'Target.md', '# T\n');
    writeVaultFile(vault.path, 'A.md', '# A\n\nSee [[Target]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const targetAbs = path.join(vault.path, 'Target.md');
    const events: string[] = [];
    let releaseAgent!: () => void;
    const agentGate = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });

    const agentWritePromise = t.app.pocket.docWorkspaces.withFileMutationLock(targetAbs, vault.id, async () => {
      events.push('agent-lock-acquired');
      markAcquired();
      await agentGate;
      writeVaultFile(vault.path, 'Target.md', '# T agent edit\n');
      events.push('agent-write-done');
    });

    await acquired;
    const renamePromise = t.app.pocket.notesLinks
      .executeRename(vault.id, 'Target.md', 'Moved.md')
      .then((res) => {
        events.push('rename-done');
        return res;
      });

    await new Promise((r) => setTimeout(r, 30));
    // Rename MUST wait until the agent releases Target.md's per-file lock!
    expect(events).toEqual(['agent-lock-acquired']);
    releaseAgent();

    const [, renameRes] = await Promise.all([agentWritePromise, renamePromise]);
    expect(events).toEqual(['agent-lock-acquired', 'agent-write-done', 'rename-done']);
    expect(renameRes.ok).toBe(true);
    // No split file: Target.md does not exist, Moved.md carries the agent's edit, and A.md links to Moved.
    expect(fs.existsSync(targetAbs)).toBe(false);
    expect(fs.readFileSync(path.join(vault.path, 'Moved.md'), 'utf8')).toBe('# T agent edit\n');
    expect(fs.readFileSync(path.join(vault.path, 'A.md'), 'utf8')).toContain('[[Moved]]');
  });

  it('serializes uploadFile, restoreVersion, and undoTurn on per-file locks and deduplicates undo-displaced snapshot rows', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'WritersLock', 'writers-lock');
    writeVaultFile(vault.path, 'Doc.md', '# Initial\n');
    await t.app.pocket.docWorkspaces.ensureFileFresh(vault.id, 'Doc.md');
    const docAbs = path.join(vault.path, 'Doc.md');

    // 1. `uploadFile` streams without holding the lock, then waits on the per-file lock
    //    and snapshots the concurrent edit made inside the lock as `prevSha256`.
    const uploadEvents: string[] = [];
    let releaseLock1!: () => void;
    const gate1 = new Promise<void>((r) => {
      releaseLock1 = r;
    });
    let markAcq1!: () => void;
    const acq1 = new Promise<void>((r) => {
      markAcq1 = r;
    });

    const lock1Promise = t.app.pocket.docWorkspaces.withFileMutationLock(docAbs, vault.id, async () => {
      uploadEvents.push('lock1-start');
      markAcq1();
      await gate1;
      writeVaultFile(vault.path, 'Doc.md', '# Concurrent edit while uploading\n');
      uploadEvents.push('lock1-done');
    });
    await acq1;

    async function* uploadChunks(): AsyncIterable<Buffer> {
      uploadEvents.push('upload-streamed');
      yield Buffer.from('# Uploaded replacement\n', 'utf8');
    }

    const uploadPromise = t.app.pocket.docWorkspaces
      .uploadFile(vault.id, '', 'Doc.md', uploadChunks())
      .then((entry) => {
        uploadEvents.push('upload-done');
        return entry;
      });

    await new Promise((r) => setTimeout(r, 30));
    // Streaming completed while lock1 was held, but the atomic swap waited on lock1!
    expect(uploadEvents).toEqual(['lock1-start', 'upload-streamed']);
    releaseLock1();
    await Promise.all([lock1Promise, uploadPromise]);
    expect(uploadEvents).toEqual(['lock1-start', 'upload-streamed', 'lock1-done', 'upload-done']);
    expect(fs.readFileSync(docAbs, 'utf8')).toBe('# Uploaded replacement\n');

    // Verify the concurrent edit made during lock1 was snapshotted into version history!
    const versionsAfterUpload = t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'Doc.md').versions;
    const latestUploadVer = versionsAfterUpload[0]!;
    expect(latestUploadVer.prevSha256).toBeTruthy();
    const prevBlob = t.app.pocket.docWorkspaces.readVersionBlob(vault.id, latestUploadVer.id, 'previous');
    expect(fs.readFileSync(prevBlob.blobPath, 'utf8')).toBe('# Concurrent edit while uploading\n');

    // 2. `restoreVersion` waits behind `withFileMutationLock`.
    const restoreEvents: string[] = [];
    let releaseLock2!: () => void;
    const gate2 = new Promise<void>((r) => {
      releaseLock2 = r;
    });
    let markAcq2!: () => void;
    const acq2 = new Promise<void>((r) => {
      markAcq2 = r;
    });

    const lock2Promise = t.app.pocket.docWorkspaces.withFileMutationLock(docAbs, vault.id, async () => {
      restoreEvents.push('lock2-start');
      markAcq2();
      await gate2;
      restoreEvents.push('lock2-done');
    });
    await acq2;
    const restorePromise = t.app.pocket.docWorkspaces
      .restoreVersion(vault.id, latestUploadVer.id, { target: 'previous' })
      .then((res) => {
        restoreEvents.push('restore-done');
        return res;
      });
    await new Promise((r) => setTimeout(r, 25));
    expect(restoreEvents).toEqual(['lock2-start']);
    releaseLock2();
    const [, restoreRes] = await Promise.all([lock2Promise, restorePromise]);
    expect(restoreEvents).toEqual(['lock2-start', 'lock2-done', 'restore-done']);
    expect(restoreRes.ok).toBe(true);
    expect(fs.readFileSync(docAbs, 'utf8')).toBe('# Concurrent edit while uploading\n');

    // 3. `undoTurn` waits behind `withFileMutationLock` and observes the edit made inside the lock.
    const docBeforeTurn = await t.app.pocket.notesVaults.readNote(vault.id, 'Doc.md');
    const turnId = 'turn_lock_test';
    await t.app.pocket.docWorkspaces.saveTextFile(
      vault.id,
      'Doc.md',
      '# Agent turn edit\n',
      docBeforeTurn.version,
      { actor: 'agent:chat1', chatId: 'chat1', turnId, toolUseId: 'tu1' },
    );

    const turnEvents: string[] = [];
    let releaseLock3!: () => void;
    const gate3 = new Promise<void>((r) => {
      releaseLock3 = r;
    });
    let markAcq3!: () => void;
    const acq3 = new Promise<void>((r) => {
      markAcq3 = r;
    });

    const lock3Promise = t.app.pocket.docWorkspaces.withFileMutationLock(docAbs, vault.id, async () => {
      turnEvents.push('lock3-start');
      markAcq3();
      await gate3;
      writeVaultFile(vault.path, 'Doc.md', '# Later edit inside lock3\n');
      turnEvents.push('lock3-done');
    });
    await acq3;
    const undoTurnPromise = t.app.pocket.docWorkspaces
      .undoTurn('chat1', turnId, { confirmConflicts: false })
      .then((res) => {
        turnEvents.push('undoTurn-done');
        return res;
      });
    await new Promise((r) => setTimeout(r, 25));
    expect(turnEvents).toEqual(['lock3-start']);
    releaseLock3();
    const [, undoTurnRes] = await Promise.all([lock3Promise, undoTurnPromise]);
    expect(turnEvents).toEqual(['lock3-start', 'lock3-done', 'undoTurn-done']);
    expect(undoTurnRes.ok).toBe(false);
    expect(undoTurnRes.skippedConflicts.some((c) => c.relPath === 'Doc.md')).toBe(true);
    expect(fs.readFileSync(docAbs, 'utf8')).toBe('# Later edit inside lock3\n');

    // 4. Deduplication of `undo-displaced:` version rows on forced retry after an I/O error
    //    occurring right after the displaced-file snapshot was written.
    writeVaultFile(vault.path, 'Orig.md', '# Orig\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);
    const mv = await t.app.pocket.notesLinks.executeRename(vault.id, 'Orig.md', 'Dest.md');
    writeVaultFile(vault.path, 'Orig.md', '# Displaced content\n');
    const origSha = (await t.app.pocket.notesVaults.readNote(vault.id, 'Orig.md')).version;

    const origCopy = fs.copyFileSync;
    let failCopyOnce = true;
    fs.copyFileSync = ((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      if (failCopyOnce && String(dest).includes('Orig.md.undo.')) {
        failCopyOnce = false;
        throw new Error('Simulated transient EIO during undo copy');
      }
      return origCopy(src, dest, mode);
    }) as typeof fs.copyFileSync;
    try {
      await expect(
        t.app.pocket.docWorkspaces.undoWorkspaceChange(vault.id, mv.changeId, { confirmConflicts: true }),
      ).rejects.toThrow(DocWorkspacePartialUndoError);
    } finally {
      fs.copyFileSync = origCopy;
    }

    // Retry confirmed undo after transient I/O error clears: must succeed and keep only ONE `undo-displaced:` row!
    const confirmed = await t.app.pocket.docWorkspaces.undoWorkspaceChange(vault.id, mv.changeId, {
      confirmConflicts: true,
    });
    expect(confirmed.ok).toBe(true);
    const displacedRows = t.app.pocket.docWorkspaces
      .listFileVersions(vault.id, 'Orig.md')
      .versions.filter((v) => v.toolUseId === `undo-displaced:${mv.changeId}` && v.sha256 === origSha);
    expect(displacedRows).toHaveLength(1);
  });
});

describe('PA-193 round-6 review fixes: unlocked data-dir upload staging, revocable FileLockToken, folder-rename re-list & ancestor locking, contended rename replan, undoTurn idempotency', () => {
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
  });

  it('streams Notes vault uploads to data-dir staging outside the vault write lock so concurrent saves to other notes complete immediately', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'UnlockedUpload', 'unlocked-upload');
    writeVaultFile(vault.path, 'Other.md', '# Other initial\n');
    gitIn(vault.path, ['add', '-A']);
    gitIn(vault.path, ['commit', '-m', 'Initial note']);

    const otherBefore = await t.app.pocket.notesVaults.readNote(vault.id, 'Other.md');
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = t.app.server.address() as AddressInfo;
    const stagingDir = path.join(fs.realpathSync(t.workspaceRoot), 'doc-workspaces', vault.id, 'uploads');

    // Start a real chunked HTTP upload and pause mid-stream after the first chunk lands in staging.
    let uploadReq: http.ClientRequest | null = null;
    const uploadResponsePromise = new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          method: 'POST',
          path: `/api/doc-workspaces/${vault.id}/files/upload?name=${encodeURIComponent('Streamed.md')}`,
          headers: {
            ...authHeaders(t!.cookie),
            origin: `http://127.0.0.1:${addr.port}`,
            'content-type': 'application/octet-stream',
            'transfer-encoding': 'chunked',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      uploadReq = req;
      req.on('error', reject);
      req.write(Buffer.from('# Part 1\n', 'utf8'));
    });

    try {
      // Wait until the server has created the staged temp file under `derivedRootDir/<id>/uploads/`.
      await waitFor(
        () => fs.existsSync(stagingDir) && fs.readdirSync(stagingDir).some((n) => n.endsWith('.part')),
        { timeout: 3000 },
      );

      // Crucial: zero `.part` / `.upload` temp files inside the vault directory while streaming!
      const vaultEntriesMidStream = fs.readdirSync(vault.path);
      expect(vaultEntriesMidStream.some((n) => n.includes('.upload.') || n.endsWith('.part'))).toBe(false);
      expect(fs.existsSync(path.join(vault.path, 'Streamed.md'))).toBe(false);

      // While the upload stream is STILL open and paused, save an unrelated note (`Other.md`).
      // Because upload streaming no longer holds `withVaultWriteLock`, this PUT MUST complete immediately!
      const saveRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: {
          path: 'Other.md',
          content: '# Other saved while upload is streaming\n',
          baseVersion: otherBefore.version,
        },
      });
      expect(saveRes.statusCode).toBe(200);
      expect(fs.readFileSync(path.join(vault.path, 'Other.md'), 'utf8')).toBe(
        '# Other saved while upload is streaming\n',
      );

      // Now finish streaming the upload and verify it commits cleanly under the vault + file lock.
      uploadReq!.write(Buffer.from('# Part 2\n', 'utf8'));
      uploadReq!.end();
      const uploadRes = await uploadResponsePromise;
      expect(uploadRes.statusCode).toBe(201);
      expect(fs.readFileSync(path.join(vault.path, 'Streamed.md'), 'utf8')).toBe('# Part 1\n# Part 2\n');
      // Staging temp file was cleaned up / moved out of the staging directory.
      expect(fs.readdirSync(stagingDir).filter((n) => n.endsWith('.part'))).toEqual([]);
    } catch (err) {
      uploadReq?.destroy();
      await uploadResponsePromise.catch(() => undefined);
      throw err;
    }
  });

  it('serializes folder rename against concurrent creation of a not-yet-existing child file and re-lists it before moving', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'FolderCreateRace', 'folder-create-race');
    writeVaultFile(vault.path, 'F/Existing.md', '# Existing\n');
    writeVaultFile(vault.path, 'Index.md', '# Index\n\nSee [[Existing]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const newChildAbs = path.join(vault.path, 'F', 'BrandNew.md');
    expect(fs.existsSync(newChildAbs)).toBe(false);

    const events: string[] = [];
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    let markCreateAcq!: () => void;
    const createAcq = new Promise<void>((r) => {
      markCreateAcq = r;
    });

    // Writer acquires lock on a NOT-YET-EXISTING file inside `F/` -> must also lock ancestor `F`.
    const createPromise = t.app.pocket.docWorkspaces.withFileMutationLock(newChildAbs, vault.id, async () => {
      events.push('create-lock-start');
      markCreateAcq();
      await createGate;
      writeVaultFile(vault.path, 'F/BrandNew.md', '# Brand New\n\nBack to [[Existing]].\n');
      events.push('create-lock-done');
    });

    await createAcq;
    const renamePromise = t.app.pocket.notesLinks
      .executeRename(vault.id, 'F', 'G')
      .then((res) => {
        events.push('rename-done');
        return res;
      });

    await new Promise((r) => setTimeout(r, 30));
    // Folder rename MUST wait until the writer creating `F/BrandNew.md` releases `F`'s ancestor lock!
    expect(events).toEqual(['create-lock-start']);
    releaseCreate();

    const [, renameRes] = await Promise.all([createPromise, renamePromise]);
    expect(events).toEqual(['create-lock-start', 'create-lock-done', 'rename-done']);
    expect(renameRes.ok).toBe(true);
    // `withWorkspaceEntryLocks` re-listed `F/` inside the lock and `executeRename` replanned, so BOTH
    // files moved cleanly into `G/` and `F/` is completely gone (never orphaned!).
    expect(renameRes.movedFileCount).toBe(2);
    expect(fs.existsSync(path.join(vault.path, 'F'))).toBe(false);
    expect(fs.existsSync(path.join(vault.path, 'G/Existing.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'G/BrandNew.md'))).toBe(true);
  });

  it('uses explicit revocable FileLockToken so detached timers never inherit locks and revoked tokens cannot bypass later locks', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'RevocableToken', 'revocable-token');
    writeVaultFile(vault.path, 'Doc.md', '# Initial\n');
    const docAbs = path.join(vault.path, 'Doc.md');

    const events: string[] = [];
    let leakedToken: FileLockToken | undefined;
    let detachedDone!: () => void;
    const detachedPromise = new Promise<void>((r) => {
      detachedDone = r;
    });

    await t.app.pocket.docWorkspaces.withWorkspaceEntryLocks(vault.id, ['Doc.md'], async (token) => {
      leakedToken = token;
      events.push('outer-start');
      expect(t!.app.pocket.docWorkspaces.lockTokenCovers(token, vault.id, ['Doc.md'])).toBe(true);

      // Fire-and-forget timer scheduled inside the locked section MUST NOT inherit the lock!
      setTimeout(() => {
        void t!.app.pocket.docWorkspaces
          .withFileMutationLock(docAbs, vault.id, async () => {
            events.push('detached-entered');
          })
          .finally(() => detachedDone());
      }, 0);

      await new Promise((r) => setTimeout(r, 40));
      events.push('outer-end');
    });

    await detachedPromise;
    // Detached timer could NOT enter until AFTER `withWorkspaceEntryLocks` released its lock!
    expect(events).toEqual(['outer-start', 'outer-end', 'detached-entered']);

    // Token was revoked on exit.
    expect(leakedToken).toBeDefined();
    expect(t.app.pocket.docWorkspaces.lockTokenCovers(leakedToken, vault.id, ['Doc.md'])).toBe(false);

    // Passing the revoked token later MUST NOT bypass an active lock held by another writer.
    const docVer = (await t.app.pocket.notesVaults.readNote(vault.id, 'Doc.md')).version;
    const revokeEvents: string[] = [];
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((r) => {
      releaseHolder = r;
    });
    let markHolderAcq!: () => void;
    const holderAcq = new Promise<void>((r) => {
      markHolderAcq = r;
    });

    const holderPromise = t.app.pocket.docWorkspaces.withFileMutationLock(docAbs, vault.id, async () => {
      revokeEvents.push('holder-start');
      markHolderAcq();
      await holderGate;
      revokeEvents.push('holder-end');
    });
    await holderAcq;

    const saveWithStaleToken = t.app.pocket.docWorkspaces
      .saveTextFile(vault.id, 'Doc.md', '# Saved after wait\n', docVer, 'user', {
        fileLockToken: leakedToken,
      })
      .then((res) => {
        revokeEvents.push('save-done');
        return res;
      });

    await new Promise((r) => setTimeout(r, 30));
    expect(revokeEvents).toEqual(['holder-start']);
    releaseHolder();

    await Promise.all([holderPromise, saveWithStaleToken]);
    expect(revokeEvents).toEqual(['holder-start', 'holder-end', 'save-done']);
    expect(fs.readFileSync(docAbs, 'utf8')).toBe('# Saved after wait\n');
  });

  it('recomputes executeRename plan and expands locks when contended so a newly added linker is rewritten too', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'ContendedReplan', 'contended-replan');
    writeVaultFile(vault.path, 'Target.md', '# Target\n');
    writeVaultFile(vault.path, 'ExistingLinker.md', '# Existing\n\nSee [[Target]].\n');
    t.app.pocket.notesLinks.ensureVaultIndexed(vault.id);

    const targetAbs = path.join(vault.path, 'Target.md');
    let releaseLock!: () => void;
    const gate = new Promise<void>((r) => {
      releaseLock = r;
    });
    let markAcq!: () => void;
    const acq = new Promise<void>((r) => {
      markAcq = r;
    });

    const holderPromise = t.app.pocket.docWorkspaces.withFileMutationLock(targetAbs, vault.id, async () => {
      markAcq();
      await gate;
      // While holding Target.md's lock (after executeRename computed its initial plan),
      // create a brand-new note linking to [[Target]] that wasn't in the initial lock set!
      writeVaultFile(vault.path, 'LateLinker.md', '# Late Linker\n\nAlso links [[Target]].\n');
    });

    await acq;
    const renamePromise = t.app.pocket.notesLinks.executeRename(vault.id, 'Target.md', 'Moved.md');
    await new Promise((r) => setTimeout(r, 30));
    releaseLock();

    const [, renameRes] = await Promise.all([holderPromise, renamePromise]);
    expect(renameRes.ok).toBe(true);
    expect(renameRes.updatedNotePaths.sort()).toEqual(['ExistingLinker.md', 'LateLinker.md']);
    expect(fs.readFileSync(path.join(vault.path, 'ExistingLinker.md'), 'utf8')).toContain('[[Moved]]');
    expect(fs.readFileSync(path.join(vault.path, 'LateLinker.md'), 'utf8')).toContain('[[Moved]]');
  });

  it('re-checks isTurnUndone inside undoTurn lock and makes forced re-runs of an already-undone turn a zero-row no-op', async () => {
    t = await createTestAppWithNotes();
    const vault = await createVault(t, 'UndoTurnIdempotent', 'undo-turn-idempotent');
    writeVaultFile(vault.path, 'A.md', '# A v0\n');
    writeVaultFile(vault.path, 'B.md', '# B v0\n');
    const aV0 = (await t.app.pocket.notesVaults.readNote(vault.id, 'A.md')).version;
    const bV0 = (await t.app.pocket.notesVaults.readNote(vault.id, 'B.md')).version;

    const turnId = 'turn_round6_idempotent';
    await t.app.pocket.docWorkspaces.saveTextFile(vault.id, 'A.md', '# A v1\n', aV0, {
      actor: 'agent:chat1',
      chatId: 'chat1',
      turnId,
      toolUseId: 'tu-a',
    });
    await t.app.pocket.docWorkspaces.saveTextFile(vault.id, 'B.md', '# B v1\n', bV0, {
      actor: 'agent:chat1',
      chatId: 'chat1',
      turnId,
      toolUseId: 'tu-b',
    });

    // External edit to B.md triggers a partial Pass 1 followed by forced Pass 2.
    writeVaultFile(vault.path, 'B.md', '# B external\n');

    const pass1 = await t.app.pocket.docWorkspaces.undoTurn('chat1', turnId, { confirm: false });
    expect(pass1.ok).toBe(false);
    expect(pass1.restoredPaths).toEqual(['A.md']);
    expect(pass1.skippedConflicts.map((c) => c.relPath)).toEqual(['B.md']);
    expect(t.app.pocket.docWorkspaces.isTurnUndone(turnId)).toBe(false);

    const aVersionsAfterPass1 = t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'A.md').versions.length;
    const pass2 = await t.app.pocket.docWorkspaces.undoTurn('chat1', turnId, { confirm: true });
    expect(pass2.ok).toBe(true);
    // Already-restored A.md was skipped cleanly without inserting a duplicate undo row!
    expect(pass2.restoredPaths).toEqual(['B.md']);
    expect(t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'A.md').versions.length).toBe(aVersionsAfterPass1);
    expect(t.app.pocket.docWorkspaces.isTurnUndone(turnId)).toBe(true);

    const aCountDone = t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'A.md').versions.length;
    const bCountDone = t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'B.md').versions.length;

    // Pass 3 (forced re-run after complete undo) MUST be a clean no-op with zero new version rows.
    const pass3 = await t.app.pocket.docWorkspaces.undoTurn('chat1', turnId, { confirm: true });
    expect(pass3.ok).toBe(false);
    expect(pass3.restoredPaths).toEqual([]);
    expect(pass3.versions).toEqual([]);
    expect(t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'A.md').versions.length).toBe(aCountDone);
    expect(t.app.pocket.docWorkspaces.listFileVersions(vault.id, 'B.md').versions.length).toBe(bCountDone);

    // Concurrent `undoTurn` calls racing on a fresh turn: exactly one restores, the second observes `isTurnUndone` inside the lock.
    const turnId2 = 'turn_round6_race';
    const aCur = (await t.app.pocket.notesVaults.readNote(vault.id, 'A.md')).version;
    await t.app.pocket.docWorkspaces.saveTextFile(vault.id, 'A.md', '# A v2\n', aCur, {
      actor: 'agent:chat1',
      chatId: 'chat1',
      turnId: turnId2,
      toolUseId: 'tu-a2',
    });
    const [race1, race2] = await Promise.all([
      t.app.pocket.docWorkspaces.undoTurn('chat1', turnId2, { confirm: true }),
      t.app.pocket.docWorkspaces.undoTurn('chat1', turnId2, { confirm: true }),
    ]);
    const okCount = [race1, race2].filter((r) => r.ok).length;
    expect(okCount).toBe(1);
    const loser = race1.ok ? race2 : race1;
    expect(loser.restoredPaths).toEqual([]);
    expect(loser.versions).toEqual([]);
  });
});
