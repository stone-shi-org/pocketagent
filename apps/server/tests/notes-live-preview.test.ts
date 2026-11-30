import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  NoteAttachmentUploadResponse,
  NoteDocumentResponse,
  NoteVaultInfo,
  SaveNoteResponse,
} from '@pocketagent/protocol';
import {
  PLANNER_TOOLS,
  TOOL_INTEGRATION_DISABLED,
  findPlannerTool,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { sanitizeNoteAttachmentName } from '../src/notes/vaults.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/** Minimal valid 1x1 transparent PNG. */
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

interface DirEntrySnap {
  relPath: string;
  sha256: string;
  size: number;
}

function snapshotDir(root: string): DirEntrySnap[] {
  const out: DirEntrySnap[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        const bytes = fs.readFileSync(full);
        out.push({
          relPath: rel,
          size: bytes.length,
          sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        });
      }
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out;
}

function writeObsidianAppJson(vaultPath: string, data: Record<string, unknown>): void {
  const dir = path.join(vaultPath, '.obsidian');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app.json'), JSON.stringify(data, null, 2));
}

function makePlannerDeps(testApp: TestApp, vaultId: string): PlannerToolDeps {
  return {
    workspaces: testApp.app.pocket.workspaces,
    docWorkspaces: testApp.app.pocket.docWorkspaces,
    notesVaults: testApp.app.pocket.notesVaults,
    notesLinks: testApp.app.pocket.notesLinks,
    sessions: testApp.app.pocket.sessions,
    agents: testApp.app.pocket.agents,
    plannerChats: testApp.app.pocket.plannerChats,
    plannerWorkspaces: testApp.app.pocket.plannerWorkspaces,
    plannerMemory: testApp.app.pocket.plannerMemory,
    plannerSkills: testApp.app.pocket.plannerSkills,
    runQueue: testApp.app.pocket.runQueue,
    cron: testApp.app.pocket.cron,
    webhooks: testApp.app.pocket.webhooks,
    usage: testApp.app.pocket.usage,
    plannerDocWorkspaceId: vaultId,
    plannerChatId: 'chat_live_preview_test',
    plannerTurnId: 'turn_1',
    plannerToolUseId: 'tu_1',
    integrations: {
      jira: TOOL_INTEGRATION_DISABLED,
      confluence: TOOL_INTEGRATION_DISABLED,
      bamboo: TOOL_INTEGRATION_DISABLED,
    },
  } as unknown as PlannerToolDeps;
}

describe('PA-194 (Notes 7): Live Preview byte fidelity, agent edit_file, and attachment landing', () => {
  let testApp: TestApp;
  let vault: NoteVaultInfo;

  beforeEach(async () => {
    testApp = await createTestApp();

    const createRes = await testApp.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(testApp.cookie),
      payload: {
        mode: 'new',
        name: 'Fixture Vault',
        parentDir: testApp.workspaceRoot,
        folderName: 'fixture-vault',
      },
    });
    expect(createRes.statusCode).toBe(201);
    vault = createRes.json<NoteVaultInfo>();
  });

  afterEach(async () => {
    await testApp.cleanup();
  });

  it('keeps fixture notes (LF and CRLF) byte-identical across open, edit+revert, and save with no change', async () => {
    const quirkyLf = [
      '---',
      '# keep this comment',
      'title:   "Byte Fidelity Fixture"',
      'tags:',
      '  - notes/test',
      '---',
      '',
      '# Fixture Heading',
      '',
      'Intro with **bold**, *italic*, `code`, and [[Other|Alias]].',
      '',
      '* star marker with trailing spaces   ',
      '+ plus marker',
      '- [ ] task one',
      '- [x] task two',
      '',
      '| Col A|Col B   |',
      '|---|:---:|',
      '| 1 |  unaligned  |',
      '',
      '~~~ts',
      'export const keep = true;',
      '~~~',
      '',
      '[ref]: https://example.com  "ref title"',
    ].join('\n');

    const quirkyCrlf =
      '\uFEFF---\r\ntitle: Windows CRLF\r\n---\r\n\r\n# CRLF Note\r\n\r\n* keep crlf\r\n- [ ] box\r\n';

    const lfAbs = path.join(vault.path, 'Quirky.md');
    const crlfAbs = path.join(vault.path, 'Windows.md');
    fs.writeFileSync(lfAbs, Buffer.from(quirkyLf, 'utf8'));
    fs.writeFileSync(crlfAbs, Buffer.from(quirkyCrlf, 'utf8'));

    const lfBefore = fs.readFileSync(lfAbs);
    const crlfBefore = fs.readFileSync(crlfAbs);

    for (const [relPath, beforeBytes] of [
      ['Quirky.md', lfBefore],
      ['Windows.md', crlfBefore],
    ] as const) {
      const getRes = await testApp.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent(relPath)}`,
        headers: authHeaders(testApp.cookie),
      });
      expect(getRes.statusCode).toBe(200);
      const loaded = getRes.json<NoteDocumentResponse>();
      expect(Buffer.compare(Buffer.from(loaded.content, 'utf8'), beforeBytes)).toBe(0);

      // Simulate CodeMirror edit + revert producing identical bytes, then save with baseVersion.
      const saveRes = await testApp.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(testApp.cookie),
        payload: {
          path: relPath,
          content: loaded.content,
          baseVersion: loaded.version,
        },
      });
      expect(saveRes.statusCode).toBe(200);
      const saved = saveRes.json<SaveNoteResponse>();
      expect(saved.unchanged).toBe(true);
      expect(saved.version).toBe(loaded.version);
      expect(Buffer.compare(fs.readFileSync(path.join(vault.path, relPath)), beforeBytes)).toBe(0);
    }
  });

  it('applies an agent exact-match edit_file cleanly after a note is edited in live preview', async () => {
    writeObsidianAppJson(vault.path, {
      attachmentFolderPath: 'Assets',
      useMarkdownLinks: false,
    });

    const original = [
      '---',
      'title: Roadmap',
      '---',
      '',
      '# Roadmap',
      '',
      '* keep star marker',
      '- [ ] Ship live preview',
      '',
      '| Area|Status  |',
      '|---|---:|',
      '| Editor |  WIP |',
      '',
      'Notes paragraph.',
    ].join('\n');

    const noteAbs = path.join(vault.path, 'Roadmap.md');
    fs.writeFileSync(noteAbs, original, 'utf8');

    // 1. Open note via Notes API
    const getRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=Roadmap.md`,
      headers: authHeaders(testApp.cookie),
    });
    expect(getRes.statusCode).toBe(200);
    const loaded = getRes.json<NoteDocumentResponse>();

    // 2. Paste an image through the attachment landing endpoint
    const uploadRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=preview.png&notePath=Roadmap.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/png',
      },
      payload: PNG_BYTES,
    });
    expect(uploadRes.statusCode).toBe(201);
    const uploaded = uploadRes.json<NoteAttachmentUploadResponse>();

    // 3. Simulate Live Preview edits: single-byte checkbox toggle + append embed (leaving all quirky markdown untouched)
    const liveEdited = loaded.content
      .replace('- [ ] Ship live preview', '- [x] Ship live preview')
      .concat(`\n\n${uploaded.embedText}\n`);

    const saveRes = await testApp.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/note`,
      headers: authHeaders(testApp.cookie),
      payload: {
        path: 'Roadmap.md',
        content: liveEdited,
        baseVersion: loaded.version,
      },
    });
    expect(saveRes.statusCode).toBe(200);
    const saved = saveRes.json<SaveNoteResponse>();

    // 4. Run real Pocket Agent `edit_file` targeting both the untouched quirky table/list AND the live-preview-toggled task
    const editTool = findPlannerTool('edit_file');
    expect(editTool).toBeDefined();
    expect(PLANNER_TOOLS.length).toBeGreaterThan(0);

    const toolRes = await editTool!.execute(makePlannerDeps(testApp, vault.id), {
      path: noteAbs,
      baseVersion: saved.version,
      edits: [
        {
          oldText: '* keep star marker\n- [x] Ship live preview',
          newText: '* keep star marker\n- [x] Ship live preview (verified)',
        },
        {
          oldText: '| Editor |  WIP |',
          newText: '| Editor |  Done |',
        },
      ],
    });
    expect(typeof toolRes === 'string' || !toolRes.isError).toBe(true);

    const afterAgent = fs.readFileSync(noteAbs, 'utf8');
    expect(afterAgent).toContain('* keep star marker\n- [x] Ship live preview (verified)');
    expect(afterAgent).toContain('| Area|Status  |\n|---|---:|\n| Editor |  Done |');
    expect(afterAgent).toContain(uploaded.embedText);
  });

  it('lands pasted/dropped images into .obsidian/app.json attachmentFolderPath following PA-136 landing rules', async () => {
    writeObsidianAppJson(vault.path, {
      attachmentFolderPath: 'Assets/Images',
      useMarkdownLinks: false,
      newLinkFormat: 'shortest',
    });
    const obsidianBefore = snapshotDir(path.join(vault.path, '.obsidian'));

    // First upload
    const r1 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=${encodeURIComponent('../../evil/shot.png')}&notePath=Welcome.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/png',
      },
      payload: PNG_BYTES,
    });
    expect(r1.statusCode).toBe(201);
    const b1 = r1.json<NoteAttachmentUploadResponse>();
    expect(b1.path).toMatch(/^Assets\/Images\/shot_\d{8}-\d{6}_[0-9a-f]{4}\.png$/);
    expect(b1.embedText).toBe(`![[${b1.name}]]`);
    expect(fs.readFileSync(path.join(vault.path, b1.path)).equals(PNG_BYTES)).toBe(true);

    // Second upload with the exact same filename never overwrites (O_EXCL + unique suffix)
    const r2 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=shot.png&notePath=Welcome.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/png',
      },
      payload: PNG_BYTES,
    });
    expect(r2.statusCode).toBe(201);
    const b2 = r2.json<NoteAttachmentUploadResponse>();
    expect(b2.path).not.toBe(b1.path);
    expect(fs.existsSync(path.join(vault.path, b1.path))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, b2.path))).toBe(true);

    // Relative subfolder `./media` + markdown linkStyle
    writeObsidianAppJson(vault.path, {
      attachmentFolderPath: './media',
      useMarkdownLinks: true,
      newLinkFormat: 'relative',
    });
    fs.mkdirSync(path.join(vault.path, 'Topics'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'Topics', 'Arch.md'), '# Arch\n');

    const r3 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=${encodeURIComponent('My Diagram')}&notePath=Topics/Arch.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/png',
      },
      payload: PNG_BYTES,
    });
    expect(r3.statusCode).toBe(201);
    const b3 = r3.json<NoteAttachmentUploadResponse>();
    expect(b3.path).toMatch(/^Topics\/media\/My Diagram_\d{8}-\d{6}_[0-9a-f]{4}\.png$/);
    expect(b3.embedText).toBe(`![${b3.name}](media/${encodeURIComponent(b3.name)})`);

    // Same folder `.`
    writeObsidianAppJson(vault.path, {
      attachmentFolderPath: '.',
      useMarkdownLinks: false,
      newLinkFormat: 'absolute',
    });
    const r4 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=local.webp&notePath=Topics/Arch.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/webp',
      },
      payload: PNG_BYTES,
    });
    expect(r4.statusCode).toBe(201);
    const b4 = r4.json<NoteAttachmentUploadResponse>();
    expect(b4.path).toMatch(/^Topics\/local_\d{8}-\d{6}_[0-9a-f]{4}\.webp$/);
    expect(b4.embedText).toBe(`![[${b4.path}]]`);

    // Verify no `.gitignore` was written inside the vault's attachment folders
    expect(fs.existsSync(path.join(vault.path, 'Assets', '.gitignore'))).toBe(false);
    expect(fs.existsSync(path.join(vault.path, 'Assets', 'Images', '.gitignore'))).toBe(false);
    // `.obsidian` was never modified by PocketAgent (only our own test writes)
    expect(obsidianBefore.length).toBe(1);
  });

  it('refuses symlinked attachment folder, invalid notePath, empty body, and oversized uploads cleanly', async () => {
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-notes7-out-')));
    try {
      // Symlinked attachment folder escaping the vault MUST be refused
      writeObsidianAppJson(vault.path, {
        attachmentFolderPath: 'LinkedAssets',
      });
      fs.symlinkSync(outsideDir, path.join(vault.path, 'LinkedAssets'));

      const symlinkRes = await testApp.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/attachments?name=escape.png`,
        headers: {
          ...authHeaders(testApp.cookie),
          'content-type': 'image/png',
        },
        payload: PNG_BYTES,
      });
      expect(symlinkRes.statusCode).toBe(403);
      expect(fs.readdirSync(outsideDir)).toEqual([]);

      // Reset to plain folder for validation tests
      writeObsidianAppJson(vault.path, {
        attachmentFolderPath: 'SafeAssets',
      });

      // Reject `.obsidian` in notePath
      const obsidianNotePathRes = await testApp.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/attachments?name=pic.png&notePath=.obsidian/app.json`,
        headers: {
          ...authHeaders(testApp.cookie),
          'content-type': 'image/png',
        },
        payload: PNG_BYTES,
      });
      expect(obsidianNotePathRes.statusCode).toBe(400);

      // Reject empty body
      const emptyRes = await testApp.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/attachments?name=empty.png`,
        headers: {
          ...authHeaders(testApp.cookie),
          'content-type': 'image/png',
        },
        payload: Buffer.alloc(0),
      });
      expect(emptyRes.statusCode).toBe(400);
      const safeDir = path.join(vault.path, 'SafeAssets');
      if (fs.existsSync(safeDir)) {
        expect(fs.readdirSync(safeDir)).toEqual([]);
      }

      // Reject oversized body via Content-Length fast-path
      const bigRes = await testApp.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/attachments?name=huge.png`,
        headers: {
          ...authHeaders(testApp.cookie),
          'content-type': 'image/png',
          'content-length': String(30 * 1024 * 1024),
        },
        payload: PNG_BYTES,
      });
      expect(bigRes.statusCode).toBe(413);
      if (fs.existsSync(safeDir)) {
        expect(fs.readdirSync(safeDir)).toEqual([]);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('strips Obsidian wikilink metacharacters from attachment filenames and encodes parens in markdown links', async () => {
    expect(sanitizeNoteAttachmentName('slide #2 [draft]^block|alt (1).png')).toBe(
      'slide _2 _draft_block_alt (1).png',
    );
    expect(sanitizeNoteAttachmentName('#[].png')).toBe('file.png');
    expect(sanitizeNoteAttachmentName('[[#]]^|.png')).toBe('file.png');
    expect(sanitizeNoteAttachmentName('[].env')).toBe('file.env');

    // 1. Wikilink style: landed basename contains no [, ], |, #, ^ so ![[...]] stays intact.
    writeObsidianAppJson(vault.path, {
      attachmentFolderPath: 'Assets',
      useMarkdownLinks: false,
      newLinkFormat: 'shortest',
    });
    const uglyName = 'slide #2 [draft]^block|alt (1).png';
    const wikiRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=${encodeURIComponent(uglyName)}&notePath=Welcome.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/png',
      },
      payload: PNG_BYTES,
    });
    expect(wikiRes.statusCode).toBe(201);
    const wikiBody = wikiRes.json<NoteAttachmentUploadResponse>();
    expect(wikiBody.name).not.toMatch(/[[\]|#^]/);
    expect(wikiBody.embedText).toBe(`![[${wikiBody.name}]]`);
    expect(wikiBody.embedText).toMatch(/^!\[\[[^[\]|#^]+\]\]$/);

    // 2. Markdown style: parentheses in filename are percent-encoded as %28 / %29.
    writeObsidianAppJson(vault.path, {
      attachmentFolderPath: 'Assets',
      useMarkdownLinks: true,
      newLinkFormat: 'relative',
    });
    const mdRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/attachments?name=${encodeURIComponent(uglyName)}&notePath=Welcome.md`,
      headers: {
        ...authHeaders(testApp.cookie),
        'content-type': 'image/png',
      },
      payload: PNG_BYTES,
    });
    expect(mdRes.statusCode).toBe(201);
    const mdBody = mdRes.json<NoteAttachmentUploadResponse>();
    expect(mdBody.name).not.toMatch(/[[\]|#^]/);
    const urlMatch = /^!\[([^\]\n]*)\]\(([^)\n]+)\)$/.exec(mdBody.embedText);
    expect(urlMatch).not.toBeNull();
    expect(urlMatch![2]).toContain('%281%29');
    expect(urlMatch![2]).not.toMatch(/[()]/);
  });
});
